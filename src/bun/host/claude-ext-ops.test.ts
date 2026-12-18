// The op table of the extensions manager (claude-ext-ops.ts) against a fake `Query` that answers as measured: facts F4 to
// F17 of docs/plans/claude-mcp-plugins-parity.md §2.2, corrected by §11.3. The real SDK with the Claude stub is in
// claude-ext-session.test.ts.

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Query } from "@anthropic-ai/claude-agent-sdk";
import { CLAUDE_EXT_OPS, EXT_MASK, type ClaudeExtOp, type McpServerDefinition } from "../../shared/claude-ext.ts";
import { createClaudeExtState, runClaudeExtOp, type ClaudeExtState } from "./claude-ext-ops.ts";
import { ExtOpError } from "./mode.ts";

type Rec = Record<string, unknown>;

/** An error as the SDK throws it for a refused control request. */
function refusal(message: string, errorCode?: string): Error {
  return Object.assign(new Error(message), errorCode ? { errorCode } : {});
}

/**
 * The SDK's control methods, as own properties so that a test can take one away. A `setMcpServers` call replaces the set of
 * the one before (F6) and answers with an error per server that did not come up (F29); a name nobody knows is "not found".
 */
class FakeQuery {
  readonly calls: Array<{ fn: string; args: unknown[] }> = [];
  /** Rows of servers the session was launched with. */
  rows: Rec[] = [];
  private live = new Map<string, Rec>();
  /** Why a live server does not connect, by name: an error, or a status Claude reports without one. */
  failing: Record<string, { error?: string; status?: string }> = {};
  /** What a method answers, or throws when it is an Error. */
  answers: Record<string, unknown> = {};
  /** While set, the method does not answer until the promise resolves. */
  gates: Record<string, Promise<void>> = {};

  private async call(fn: string, args: unknown[], answer: () => unknown): Promise<unknown> {
    this.calls.push({ fn, args: structuredClone(args) });
    await this.gates[fn];
    const planned = this.answers[fn];
    if (planned instanceof Error) throw planned;
    return fn in this.answers ? planned : answer();
  }
  private known(name: unknown): undefined {
    if (![...this.rows.map((r) => r.name), ...this.live.keys()].includes(name)) throw refusal(`Server not found: ${String(name)}`);
  }

  mcpServerStatus = (): unknown =>
    this.call("mcpServerStatus", [], () => [
      ...this.rows,
      ...[...this.live].map(([name, config]) => {
        const bad = this.failing[name];
        const { env: _env, ...shown } = config; // §11.3: a stdio row omits `env`, an http row keeps its headers
        return { name, scope: "dynamic", config: shown, status: bad ? (bad.status ?? "failed") : "connected", ...(bad?.error ? { error: bad.error } : {}) };
      }),
    ]);
  setMcpServers = (servers: Record<string, Rec>): unknown =>
    this.call("setMcpServers", [servers], () => {
      this.live = new Map(Object.entries(servers));
      return { added: Object.keys(servers), removed: [], errors: Object.fromEntries(Object.keys(servers).flatMap((n) => (this.failing[n]?.error ? [[n, this.failing[n].error]] : []))) };
    });
  toggleMcpServer = (name: string, enabled: boolean): unknown => this.call("toggleMcpServer", [name, enabled], () => this.known(name));
  reconnectMcpServer = (name: string): unknown => this.call("reconnectMcpServer", [name], () => this.known(name));
  mcpAuthenticate = (name: string): unknown =>
    this.call("mcpAuthenticate", [name], () => ({ authUrl: "https://auth.example.invalid/authorize?state=s1", callbackExpected: true, requiresUserAction: true, flowId: 7 }));
  mcpSubmitOAuthCallbackUrl = (name: string, url: string): unknown => this.call("mcpSubmitOAuthCallbackUrl", [name, url], () => ({}));
  mcpClearAuth = (name: string): unknown => this.call("mcpClearAuth", [name], () => ({}));
  applyFlagSettings = (s: Rec): unknown => this.call("applyFlagSettings", [s], () => undefined);
  reloadPlugins = (o: Rec): unknown =>
    this.call("reloadPlugins", [o], () => ({ commands: [], agents: [], plugins: [], mcpServers: this.rows, error_count: 2, ...(o.holdOnCacheImpact ? { held: false } : {}) }));
  reloadSkills = (): unknown => this.call("reloadSkills", [], () => ({ skills: [{ name: "a" }, { name: "b" }, { name: "c" }] }));
  getSkillsDialog = (): unknown => this.call("getSkillsDialog", [], () => ({ skills: [{ name: "review", source: "user", state: "name-only", tokens: 12 }] }));
  listPermissionRules = (): unknown => this.call("listPermissionRules", [], () => ({ state: RULES_STATE }));
  getHooksListing = (): unknown => this.call("getHooksListing", [], () => HOOKS);
  getStatus = (): unknown => this.call("getStatus", [], () => ({ sections: [{ title: "Session", rows: [{ label: "Version", value: "2.1.350" }] }] }));
  accountInfo = (): unknown => this.call("accountInfo", [], () => ({ email: "someone@example.invalid", subscriptionType: "max", internalId: "not-ours" }));
  claudeAuthenticate = (claudeAi: boolean): unknown =>
    this.call("claudeAuthenticate", [claudeAi], () => ({ manualUrl: "https://login.example.invalid/m", automaticUrl: "https://login.example.invalid/a" }));
  claudeOAuthCallback = (code: string, state: string): unknown => this.call("claudeOAuthCallback", [code, state], () => ({}));
  claudeOAuthWaitForCompletion = (): unknown => this.call("claudeOAuthWaitForCompletion", [], () => ({ account: { email: "someone@example.invalid" } }));

  callsOf(fn: string): unknown[][] {
    return this.calls.filter((c) => c.fn === fn).map((c) => c.args);
  }
}

const RULES_STATE = {
  rules: [{ behavior: "allow", source: "userSettings", rule: "Bash(ls:*)", description: { prefix: "Any command that starts with ", emphasis: "ls" }, editability: "persistent" }],
  workspaceDirectories: [{ path: "/work/extra", source: "localSettings" }],
  originalCwd: "/work",
  managedOnly: false,
  fileReach: {},
};
const HOOKS = {
  events: [{ name: "Stop", summary: "s", supportsMatcher: false, hookCount: 1 }],
  hooks: [{ event: "Stop", matcher: "", source: "userSettings", sourceLabel: "User settings", type: "command", displayText: "say done", commandText: "say done", disabled: true, editable: { matcher: "", config: { type: "command", command: "say done" } } }],
  eventCatalog: [{ name: "Stop", summary: "s", supportsMatcher: false }],
  policy: { allDisabled: true },
};

const A: McpServerDefinition = { command: "/bin/a", args: ["--port", "1"], env: { A_VALUE: "env-value-of-a-1234" } };
const B: McpServerDefinition = { type: "http", url: "https://b.example.invalid/mcp", headers: { "X-Plain": "header-value-of-b-1234" } };

function newState(over: Partial<Parameters<typeof createClaudeExtState>[0]> = {}): ClaudeExtState {
  return createClaudeExtState({ claudeVersion: "2.1.350", settings: {}, extraArgs: {}, ...over });
}
function setup(state = newState()) {
  const q = new FakeQuery();
  q.rows = [{ name: "known", status: "connected", scope: "user", config: { command: "/bin/known" } }];
  const op = (name: ClaudeExtOp, args?: unknown): Promise<unknown> => runClaudeExtOp(q as unknown as Query, name, args, state);
  return { q, state, op };
}
async function codeOf(work: Promise<unknown>): Promise<{ code: string; message: string }> {
  const e = await work.then(() => null, (x: unknown) => x);
  if (!(e instanceof ExtOpError)) throw new Error(`expected an ExtOpError, got ${String(e)}`);
  return { code: e.code, message: e.message };
}

/** Good arguments for every op, the SDK calls they lead to and the answer. */
const TABLE: Record<Exclude<ClaudeExtOp, "capabilities">, { args?: unknown; calls: Array<[string, ...unknown[]]>; result: unknown }> = {
  status: { calls: [["mcpServerStatus"]], result: [{ name: "known", status: "connected", scope: "user", config: { command: "/bin/known" } }] },
  toggle: { args: { name: "known", enabled: false }, calls: [["toggleMcpServer", "known", false]], result: null },
  reconnect: { args: { name: "known" }, calls: [["reconnectMcpServer", "known"]], result: null },
  "auth-start": {
    args: { name: "known" },
    calls: [["mcpAuthenticate", "known"]],
    result: { authUrl: "https://auth.example.invalid/authorize?state=s1", callbackExpected: true, requiresUserAction: true },
  },
  // Only the call itself: the reconnect after it is the core's, which checks the definition first (§3.7).
  "auth-callback": { args: { name: "known", url: "http://localhost:1/cb?code=c&state=s" }, calls: [["mcpSubmitOAuthCallbackUrl", "known", "http://localhost:1/cb?code=c&state=s"]], result: null },
  "auth-clear": { args: { name: "known" }, calls: [["mcpClearAuth", "known"]], result: null },
  "dynamic-add": { args: { name: "a", definition: A, fingerprint: "fa" }, calls: [["setMcpServers", { a: A }], ["mcpServerStatus"]], result: { connected: true } },
  "dynamic-remove": { args: { name: "never-added" }, calls: [], result: null },
  hold: { args: { disabledMcpjsonServers: ["x", "y"] }, calls: [["applyFlagSettings", { disabledMcpjsonServers: ["x", "y"] }]], result: null },
  "reload-plugins": {
    args: { holdOnCacheImpact: true },
    calls: [["reloadPlugins", { holdOnCacheImpact: true }]],
    result: { held: false, errorCount: 2, servers: [{ name: "known", status: "connected", scope: "user", config: { command: "/bin/known" } }] },
  },
  "reload-skills": { calls: [["reloadSkills"]], result: { count: 3 } },
  skills: { calls: [["getSkillsDialog"]], result: { skills: [{ name: "review", source: "user", state: "name-only", tokens: 12 }] } },
  rules: { calls: [["listPermissionRules"]], result: { state: RULES_STATE } },
  hooks: { calls: [["getHooksListing"]], result: HOOKS },
  info: {
    calls: [["getStatus"], ["accountInfo"]],
    result: { sections: [{ title: "Session", rows: [{ label: "Version", value: "2.1.350" }] }], account: { email: "someone@example.invalid", subscriptionType: "max" } },
  },
  "login-start": { calls: [["claudeAuthenticate", true]], result: { manualUrl: "https://login.example.invalid/m", automaticUrl: "https://login.example.invalid/a" } },
  "login-code": { args: { code: "c-1", state: "s-1" }, calls: [["claudeOAuthCallback", "c-1", "s-1"]], result: null },
  "login-wait": { calls: [["claudeOAuthWaitForCompletion"]], result: { done: true } },
};
const ROWS = Object.entries(TABLE) as Array<[Exclude<ClaudeExtOp, "capabilities">, (typeof TABLE)["status"]]>;

describe("the op table (§3.4)", () => {
  test("every op has a row here", () => {
    expect([...ROWS.map(([op]) => op), "capabilities"].sort()).toEqual([...CLAUDE_EXT_OPS].sort());
  });

  for (const [op, row] of ROWS) {
    test(`${op}: the SDK call and the answer`, async () => {
      const { q, op: run } = setup();
      expect(await run(op, row.args)).toEqual(row.result);
      expect(q.calls).toEqual(row.calls.map(([fn, ...args]) => ({ fn, args })));
    });
  }

  test("auth-start of a server that is signed in already: no address, nothing for the user to do", async () => {
    const { q, op } = setup();
    q.answers.mcpAuthenticate = { requiresUserAction: false, callbackExpected: false };
    expect(await op("auth-start", { name: "known" })).toEqual({ callbackExpected: false, requiresUserAction: false });
  });

  test("auth-start of a connector: an address and no callback to wait for (F14)", async () => {
    const { q, op } = setup();
    q.answers.mcpAuthenticate = { authUrl: "https://connectors.example.invalid/x", callbackExpected: false, requiresUserAction: true };
    expect(await op("auth-start", { name: "known" })).toEqual({ authUrl: "https://connectors.example.invalid/x", callbackExpected: false, requiresUserAction: true });
  });

  test("a held reload says what it would change (F10)", async () => {
    const { q, op } = setup();
    q.answers.reloadPlugins = { mcpServers: [], error_count: 0, held: true, cache_impact: { mcp_servers_added: ["plugin:p:s"], mcp_servers_removed: [], lsp_tool_change: "may-add" } };
    expect(await op("reload-plugins", { holdOnCacheImpact: true })).toEqual({
      held: true,
      cacheImpact: { serversAdded: ["plugin:p:s"], serversRemoved: [], lspToolChange: "may-add" },
      errorCount: 0,
      servers: [],
    });
  });

  test("a reload without the hold option is not asked to hold", async () => {
    const { q, op } = setup();
    expect(await op("reload-plugins", { holdOnCacheImpact: false })).toMatchObject({ held: false });
    expect(q.callsOf("reloadPlugins")).toEqual([[{ holdOnCacheImpact: false }]]);
  });

  test("a reload asked to refuse while busy passes that on, and a malformed one reaches nothing", async () => {
    const { q, op } = setup();
    await op("reload-plugins", { holdOnCacheImpact: true, refuseIfBusy: true });
    expect(q.callsOf("reloadPlugins")).toEqual([[{ holdOnCacheImpact: true, refuseIfBusy: true }]]);
    expect((await codeOf(op("reload-plugins", { holdOnCacheImpact: true, refuseIfBusy: "yes" }))).code).toBe("invalid");
    expect(q.callsOf("reloadPlugins")).toHaveLength(1);
  });

  test("a sign-in callback, a sign-out and a reload of skills wait for the change before them", async () => {
    const { q, op } = setup();
    let open!: () => void;
    q.gates.reconnectMcpServer = new Promise((r) => (open = r));
    const first = op("reconnect", { name: "known" });
    const later = [
      op("auth-callback", { name: "known", url: "http://localhost:1/callback?code=x" }),
      op("auth-clear", { name: "known" }),
      op("reload-skills"),
    ];
    await op("status");
    expect(q.calls.map((c) => c.fn).filter((fn) => ["mcpSubmitOAuthCallbackUrl", "mcpClearAuth", "reloadSkills"].includes(fn))).toEqual([]);
    open();
    await Promise.all([first, ...later]);
    expect(q.calls.map((c) => c.fn).filter((fn) => fn !== "mcpServerStatus")).toEqual(["reconnectMcpServer", "mcpSubmitOAuthCallbackUrl", "mcpClearAuth", "reloadSkills"]);
  });

  test("an answer without the list it is for is a failure, not an empty list", async () => {
    for (const [op, fn] of [["skills", "getSkillsDialog"], ["rules", "listPermissionRules"], ["hooks", "getHooksListing"], ["info", "getStatus"], ["login-start", "claudeAuthenticate"]] as const) {
      const { q, op: run } = setup();
      q.answers[fn] = {};
      expect((await codeOf(run(op))).code, op).toBe("failed");
    }
  });
});

describe("refusals", () => {
  for (const [op, row] of ROWS) {
    const methods = op === "dynamic-remove" ? ["setMcpServers"] : row.calls.map(([fn]) => fn).filter((fn) => op !== "dynamic-add" || fn === "setMcpServers");
    test(`${op}: an SDK without the method, and a claude that does not know the request, are both unsupported`, async () => {
      for (const fn of methods) {
        const missing = setup();
        (missing.q as unknown as Rec)[fn] = undefined;
        expect((await codeOf(missing.op(op, row.args))).code).toBe("unsupported");
        expect(missing.q.calls).toEqual([]);
        expect(((await missing.op("capabilities")) as { ops: Rec }).ops[op]).toBe(false);

        const old = setup();
        if (op === "dynamic-remove") await old.op("dynamic-add", { name: "never-added", definition: A, fingerprint: "f" });
        old.q.answers[fn] = refusal("Unsupported control request subtype: some_request", "unsupported_request");
        expect((await codeOf(old.op(op, row.args))).code).toBe("unsupported");
      }
    });
  }

  test("reload_plugins_busy is busy", async () => {
    const { q, op } = setup();
    q.answers.reloadPlugins = refusal("The session is busy, so plugins were not reloaded.", "reload_plugins_busy");
    expect((await codeOf(op("reload-plugins", { holdOnCacheImpact: true }))).code).toBe("busy");
  });

  test("any other refusal is `failed` with Claude's own words", async () => {
    const { op } = setup();
    expect(await codeOf(op("reconnect", { name: "nobody" }))).toEqual({ code: "failed", message: "Server not found: nobody" });
  });

  test("a claude that has gone is no-session, not a refusal", async () => {
    const { q, op } = setup();
    for (const message of ["Query closed before response received", "Claude Code process exited with code 1", "Cannot write to terminated process"]) {
      q.answers.mcpServerStatus = refusal(message);
      expect((await codeOf(op("status"))).code, message).toBe("no-session");
    }
  });

  test("malformed arguments are `invalid` and reach no SDK method", async () => {
    const bad: Array<[ClaudeExtOp, unknown]> = [
      ["toggle", { name: "known" }],
      ["toggle", { name: "known", enabled: "no" }],
      ["reconnect", undefined],
      ["reconnect", { name: "" }],
      ["auth-start", { name: 4 }],
      ["auth-callback", { name: "known" }],
      ["dynamic-add", { name: "a", definition: {}, fingerprint: "f" }],
      ["dynamic-add", { name: "a", definition: A }],
      ["dynamic-remove", {}],
      ["hold", { disabledMcpjsonServers: "x" }],
      ["hold", { disabledMcpjsonServers: ["x", 1] }],
      ["reload-plugins", {}],
      ["login-code", { code: "c" }],
    ];
    for (const [name, args] of bad) {
      const { q, state, op } = setup();
      expect((await codeOf(op(name, args))).code, `${name} ${JSON.stringify(args)}`).toBe("invalid");
      expect(q.calls).toEqual([]);
      expect(state.dynamic.size).toBe(0);
    }
  });
});

describe("no secret leaves the host", () => {
  const SECRETS = ["header-value-9981", "env-value-9982", "query-value-9983", "user-pass-9984", "arg-value-9985"];
  const row = {
    name: "leaky",
    status: "failed",
    scope: "user",
    error: "401 for https://u:user-pass-9984@h.example.invalid/mcp?k=query-value-9983 with X-Plain header-value-9981 and env-value-9982",
    config: {
      type: "http",
      url: "https://u:user-pass-9984@h.example.invalid/mcp?k=query-value-9983",
      headers: { "X-Plain": "header-value-9981" },
      env: { PLAIN: "env-value-9982" },
      args: ["--api-key", "arg-value-9985"],
    },
  };
  const clean = (answer: unknown): void => {
    const json = JSON.stringify(answer);
    for (const s of SECRETS) expect(json).not.toContain(s);
  };

  test("status and reload-plugins", async () => {
    const { q, op } = setup();
    q.rows = [row];
    const status = (await op("status")) as Array<{ config: Rec }>;
    clean(status);
    // The names stay, or the list would be useless.
    expect(status[0]!.config).toMatchObject({ headers: { "X-Plain": EXT_MASK }, env: { PLAIN: EXT_MASK } });
    const reload = (await op("reload-plugins", { holdOnCacheImpact: false })) as { servers: unknown[] };
    expect(reload.servers).toHaveLength(1);
    clean(reload);
  });

  test("a live server's environment value in an error, which its own row does not name", async () => {
    const { q, op } = setup();
    q.failing.a = { error: "a died: bad env-value-of-a-1234" };
    const added = await op("dynamic-add", { name: "a", definition: A, fingerprint: "fa" });
    expect(added).toEqual({ connected: false, error: `a died: bad ${EXT_MASK}` });
    const rows = (await op("status")) as Array<{ name: string; error?: string }>;
    expect(rows.find((r) => r.name === "a")?.error).toBe(`a died: bad ${EXT_MASK}`);
  });

  test("an error that repeats what the request brought", async () => {
    const { q, op } = setup();
    q.answers.setMcpServers = refusal("cannot parse header-value-of-b-1234");
    expect((await codeOf(op("dynamic-add", { name: "b", definition: B, fingerprint: "fb" }))).message).toBe(`cannot parse ${EXT_MASK}`);
    q.answers.mcpSubmitOAuthCallbackUrl = refusal("refused code one-time-code-77");
    expect((await codeOf(op("auth-callback", { name: "known", url: "http://localhost:1/cb?code=one-time-code-77&state=s" }))).message).toBe(`refused code ${EXT_MASK}`);
    q.answers.claudeOAuthCallback = refusal("exchange of login-code-88 failed");
    expect((await codeOf(op("login-code", { code: "login-code-88", state: "st" }))).message).toBe(`exchange of ${EXT_MASK} failed`);
  });

  test("a hook's headers and address, and a password in a status line", async () => {
    const { q, op } = setup();
    const url = "https://u:user-pass-9984@h.example.invalid/hook?k=query-value-9983";
    q.answers.getHooksListing = {
      ...HOOKS,
      hooks: [{ event: "Stop", matcher: "", source: "userSettings", sourceLabel: "User settings", type: "http", displayText: url, commandText: url, editable: { matcher: "", config: { type: "http", url, headers: { "X-Plain": "header-value-9981" } } } }],
    };
    const hooks = (await op("hooks")) as { hooks: Array<{ commandText: string }> };
    clean(hooks);
    expect(hooks.hooks[0]!.commandText).toContain("h.example.invalid/hook");
    q.answers.getStatus = { sections: [{ title: "Network", rows: [{ label: "Proxy", value: "http://u:user-pass-9984@proxy.example.invalid:8080" }] }] };
    const info = (await op("info")) as { sections: Array<{ rows: Array<{ value: string }> }> };
    clean(info);
    expect(info.sections[0]!.rows[0]!.value).toContain("proxy.example.invalid:8080");
  });

  test("capabilities names live servers by fingerprint and never gives a definition", async () => {
    const { op } = setup();
    await op("dynamic-add", { name: "a", definition: A, fingerprint: "fa" });
    const caps = (await op("capabilities")) as { dynamic: unknown };
    expect(caps.dynamic).toEqual([{ name: "a", fingerprint: "fa" }]);
    expect(JSON.stringify(caps)).not.toContain("/bin/a");
    expect(JSON.stringify(caps)).not.toContain("A_VALUE");
  });
});

describe("servers connected live (F6: each call replaces the set)", () => {
  test("add A then B sends A and B; remove A sends B", async () => {
    const { q, op } = setup();
    await op("dynamic-add", { name: "a", definition: A, fingerprint: "fa" });
    await op("dynamic-add", { name: "b", definition: B, fingerprint: "fb" });
    await op("dynamic-remove", { name: "a" });
    expect(q.callsOf("setMcpServers")).toEqual([[{ a: A }], [{ a: A, b: B }], [{ b: B }]]);
  });

  test("two adds sent together run one at a time, in arrival order, and both end in the set", async () => {
    const { q, state, op } = setup();
    let open!: () => void;
    q.gates.setMcpServers = new Promise((r) => (open = r));
    const first = op("dynamic-add", { name: "a", definition: A, fingerprint: "fa" });
    const second = op("dynamic-add", { name: "b", definition: B, fingerprint: "fb" });
    // A read is the positive signal that everything asked before it has started, and it waits for neither.
    expect(await op("status")).toBeArray();
    expect(q.callsOf("setMcpServers")).toEqual([[{ a: A }]]);
    open();
    expect(await Promise.all([first, second])).toEqual([{ connected: true }, { connected: true }]);
    expect(q.callsOf("setMcpServers")).toEqual([[{ a: A }], [{ a: A, b: B }]]);
    expect([...state.dynamic.keys()]).toEqual(["a", "b"]);
  });

  test("every op that changes the session waits its turn; a failed one does not stop the next", async () => {
    const { q, op } = setup();
    let open!: () => void;
    q.gates.reconnectMcpServer = new Promise((r) => (open = r));
    q.answers.toggleMcpServer = refusal("Server status: needs-auth");
    const order: string[] = [];
    const note = (name: string, work: Promise<unknown>): Promise<void> => work.then(() => void order.push(name), () => void order.push(`${name} failed`));
    const all = [
      note("reconnect", op("reconnect", { name: "known" })),
      note("toggle", op("toggle", { name: "known", enabled: true })),
      note("hold", op("hold", { disabledMcpjsonServers: [] })),
      note("reload", op("reload-plugins", { holdOnCacheImpact: true })),
      note("add", op("dynamic-add", { name: "a", definition: A, fingerprint: "fa" })),
      note("remove", op("dynamic-remove", { name: "a" })),
    ];
    for (const read of ["status", "skills", "rules", "hooks", "info", "capabilities"] as const) await op(read);
    expect(q.calls.map((c) => c.fn).filter((fn) => ["reconnectMcpServer", "toggleMcpServer", "applyFlagSettings", "reloadPlugins", "setMcpServers"].includes(fn))).toEqual(["reconnectMcpServer"]);
    open();
    await Promise.all(all);
    expect(order).toEqual(["reconnect", "toggle failed", "hold", "reload", "add", "remove"]);
  });

  test("a failed connect keeps the entry and answers with the error", async () => {
    const { q, state, op } = setup();
    q.failing.a = { error: "Connection failed" };
    expect(await op("dynamic-add", { name: "a", definition: A, fingerprint: "fa" })).toEqual({ connected: false, error: "Connection failed" });
    expect(state.dynamic.get("a")).toEqual({ definition: A, fingerprint: "fa" });
    await op("dynamic-add", { name: "b", definition: B, fingerprint: "fb" });
    expect(q.callsOf("setMcpServers").at(-1)).toEqual([{ a: A, b: B }]);
  });

  test("a server that needs a sign-in is not reported as connected, though Claude gives no error for it", async () => {
    const { q, op } = setup();
    q.failing.b = { status: "needs-auth" };
    expect(await op("dynamic-add", { name: "b", definition: B, fingerprint: "fb" })).toEqual({ connected: false });
  });

  test("a status that cannot be read after a clean answer does not turn it into a failure", async () => {
    const { q, op } = setup();
    q.answers.mcpServerStatus = refusal("Unsupported control request subtype: mcp_status");
    expect(await op("dynamic-add", { name: "a", definition: A, fingerprint: "fa" })).toEqual({ connected: true });
  });

  test("a call Claude refuses leaves the set as it was, so the next one is not refused for the same entry", async () => {
    const { q, state, op } = setup();
    await op("dynamic-add", { name: "a", definition: A, fingerprint: "fa" });
    q.answers.setMcpServers = refusal("servers.b: invalid definition");
    expect((await codeOf(op("dynamic-add", { name: "b", definition: B, fingerprint: "fb" }))).code).toBe("failed");
    expect((await codeOf(op("dynamic-add", { name: "a", definition: { command: "/bin/a2" }, fingerprint: "fa2" }))).code).toBe("failed");
    expect((await codeOf(op("dynamic-remove", { name: "a" }))).code).toBe("failed");
    expect([...state.dynamic].map(([n, s]) => [n, s.fingerprint])).toEqual([["a", "fa"]]);
    delete q.answers.setMcpServers;
    await op("dynamic-add", { name: "c", definition: { command: "/bin/c" }, fingerprint: "fc" });
    expect(q.callsOf("setMcpServers").at(-1)).toEqual([{ a: A, c: { command: "/bin/c" } }]);
  });

  test("the same name with another fingerprint replaces the definition", async () => {
    const { q, op } = setup();
    await op("dynamic-add", { name: "a", definition: A, fingerprint: "fa" });
    await op("dynamic-add", { name: "a", definition: { command: "/bin/a2" }, fingerprint: "fa2" });
    expect(q.callsOf("setMcpServers").at(-1)).toEqual([{ a: { command: "/bin/a2" } }]);
    expect(((await op("capabilities")) as { dynamic: unknown }).dynamic).toEqual([{ name: "a", fingerprint: "fa2" }]);
  });
});

describe("capabilities reports the launch and what changed since", () => {
  test("an ordinary launch hold", async () => {
    const { op } = setup(newState({ settings: { disabledMcpjsonServers: ["x"], deniedMcpServers: [{ serverName: "claude.ai Acme" }] } }));
    expect(await op("capabilities")).toEqual({
      ops: Object.fromEntries(CLAUDE_EXT_OPS.map((o) => [o, true])) as Record<ClaudeExtOp, boolean>,
      claudeVersion: "2.1.350",
      launch: { disabledMcpjsonServers: ["x"], deniedMcpServers: [{ serverName: "claude.ai Acme" }], strict: false },
      dynamic: [],
      held: ["x"],
      hold: null,
    });
  });

  test("a strict launch, with its reason", async () => {
    const { op } = setup(newState({ claudeVersion: null, extraArgs: { "strict-mcp-config": null }, reason: "unreadable" }));
    expect(await op("capabilities")).toMatchObject({ claudeVersion: null, launch: { disabledMcpjsonServers: [], deniedMcpServers: [], strict: true, reason: "unreadable" } });
  });

  test("hold: the last list is reported, the names of every list stay in `held`, and the launch list is untouched (E2)", async () => {
    const { op } = setup(newState({ settings: { disabledMcpjsonServers: ["x"] } }));
    await op("hold", { disabledMcpjsonServers: ["x", "y"] });
    await op("hold", { disabledMcpjsonServers: ["z"] });
    expect(await op("capabilities")).toMatchObject({ launch: { disabledMcpjsonServers: ["x"] }, held: ["x", "y", "z"], hold: ["z"] });
    await op("hold", { disabledMcpjsonServers: [] });
    expect(await op("capabilities")).toMatchObject({ held: ["x", "y", "z"], hold: [] });
  });

  test("a hold Claude refused is not reported as holding", async () => {
    const { q, op } = setup();
    await op("hold", { disabledMcpjsonServers: ["x"] });
    q.answers.applyFlagSettings = refusal("no");
    expect((await codeOf(op("hold", { disabledMcpjsonServers: ["y"] }))).code).toBe("failed");
    expect(await op("capabilities")).toMatchObject({ held: ["x"], hold: ["x"] });
  });
});

describe("§7.0 invariant 3: the SDK's control methods are called in claude-ext-ops.ts only", () => {
  const dir = import.meta.dir;
  const code = (file: string): string =>
    readFileSync(path.join(dir, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/ .*$/gm, "");
  /** Read from the op table itself, so a method an op gains later is covered. `applyFlagSettings` is left out: the effort setting uses it. */
  const methods = [...new Set([...code("claude-ext-ops.ts").matchAll(/methods: \[([^\]]*)\]/g)].flatMap((m) => [...m[1]!.matchAll(/"(\w+)"/g)].map((x) => x[1]!)))].filter((m) => m !== "applyFlagSettings");

  test("the list covers the table", () => {
    const called = ROWS.flatMap(([, row]) => row.calls.map(([fn]) => fn)).filter((fn) => fn !== "applyFlagSettings");
    expect([...methods].sort()).toEqual([...new Set(called)].sort());
    expect(methods).toHaveLength(17);
  });

  test("no other host source names one", () => {
    const sources = readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && f !== "claude-ext-ops.ts");
    expect(sources).toContain("claude-sdk-mode.ts");
    expect(sources).toContain("claude-ext-session.ts");
    const re = new RegExp(`\\b(?:${methods.join("|")})\\b`, "g");
    for (const file of sources) expect(code(file).match(re) ?? [], `${file} calls the SDK past claude-ext-ops.ts`).toEqual([]);
  });
});
