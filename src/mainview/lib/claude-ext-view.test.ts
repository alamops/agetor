import { describe, expect, test } from "bun:test";
import { MANAGER_SLASH_COMMANDS, type ExtConfigScope, type ExtContext, type Overview, type ServerRowStatus } from "../../shared/claude-ext.ts";
import { managerSlashTarget } from "../../shared/claude-ext-parse.ts";
import { __forTest, getClaudeExtState, openClaudeExt, type ClaudeExtIntent } from "./claude-ext-store.ts";
import {
  EXT_TONE_CLASS,
  PROJECT_ACCESS_NOTE,
  SERVER_SWITCH_NOTE,
  allowedScopes,
  intentConfirm,
  managerBadge,
  managerButtonTitle,
  serverStatusView,
  type ExtTone,
} from "./claude-ext-view.ts";

describe("serverStatusView", () => {
  const want: [ServerRowStatus, ExtTone, string][] = [
    ["connected", "success", "Connected"],
    ["needs-auth", "warning", "Needs sign-in"],
    ["failed", "danger", "Failed"],
    ["pending", "muted", "Connecting"],
    ["disabled", "muted", "Off"],
    ["held-new", "warning", "Needs approval"],
    ["held-changed", "warning", "Changed, needs approval"],
    ["rejected", "muted", "Rejected"],
    ["hidden", "muted", "Hidden"],
    ["unidentified", "warning", "Choose a connector to hide"],
    ["removed-from-file", "warning", "Removed from the file, still running"],
  ];
  for (const [status, tone, label] of want) {
    test(status, () => expect(serverStatusView({ status })).toEqual({ tone, label }));
  }

  test("an approved server that does not run yet says when it will", () => {
    const at = (connects?: "now" | "turn-end" | "apply" | "restart" | "not-in-session") =>
      serverStatusView({
        status: "approved-waiting",
        project: { folder: "/r", fingerprint: "f", state: "approved", liveConnect: true, ...(connects ? { connects } : {}) },
      });
    expect(at("now").tone).toBe("muted");
    expect(at("turn-end")).toEqual({ tone: "muted", label: "Connects when this turn ends" });
    expect(at("apply").tone).toBe("warning");
    expect(at("restart").label).toContain("Restart session");
    expect(at()).toEqual(at("restart"));
    // A session strict by its account's own arguments: no restart would load it, so none is named.
    expect(at("not-in-session")).toEqual({ tone: "muted", label: "Approved, not loaded in this account’s sessions" });
  });

  test("a server that runs although it was held is a danger, connected or not", () => {
    expect(serverStatusView({ status: "connected", violation: true }).tone).toBe("danger");
  });

  test("every tone has a class of the semantic tokens", () => {
    for (const tone of ["success", "warning", "danger"] as const) expect(EXT_TONE_CLASS[tone]).toContain(`text-${tone}`);
    expect(EXT_TONE_CLASS.muted).toContain("text-muted-foreground");
  });
});

describe("the manager's button", () => {
  const overview = (patch: Partial<Overview>): Overview => ({
    session: "live", supported: true, pending: [], attention: [], asks: [], quiet: 0, waitingChanges: 0, restart: null,
    strict: null, holdOff: false, violations: [], stack: null, ...patch,
  });
  const pending = { name: "a", folder: "/r", entry: {}, fingerprint: "f", state: "new", liveConnect: true } as const;

  test("counts what waits for the user, each kind, as a warning", () => {
    expect(managerBadge(overview({ attention: [{ name: "a", status: "failed" }] }))).toEqual({ count: 1, tone: "warning" });
    expect(managerBadge(overview({ pending: [pending] }))).toEqual({ count: 1, tone: "warning" });
    expect(managerBadge(overview({ asks: [{ id: "1", server: "a" }] }))).toEqual({ count: 1, tone: "warning" });
    expect(managerBadge(overview({ waitingChanges: 2 }))).toEqual({ count: 2, tone: "warning" });
    const all = overview({ attention: [{ name: "a", status: "failed" }], pending: [pending], asks: [{ id: "1", server: "a" }], waitingChanges: 2, quiet: 9 });
    expect(managerBadge(all)).toEqual({ count: 5, tone: "warning" });
    expect(managerButtonTitle(all)).toEndWith("5 things need you");
  });

  test("the quiet count is muted and shown only alone", () => {
    expect(managerBadge(overview({ quiet: 3 }))).toEqual({ count: 3, tone: "muted" });
    expect(managerButtonTitle(overview({ quiet: 1 }))).toEndWith("1 server is not connected");
  });

  test("nothing to say: no badge", () => {
    const plain = managerButtonTitle(null);
    expect(managerBadge(null)).toBeNull();
    expect(managerBadge(overview({}))).toBeNull();
    expect(managerButtonTitle(overview({}))).toBe(plain);
  });

  test("a host from an older build counts nothing and says what to do", () => {
    expect(managerBadge(overview({ supported: false, quiet: 2 }))).toBeNull();
    expect(managerButtonTitle(overview({ supported: false }))).toBe("Restart session to manage");
  });
});

describe("allowedScopes", () => {
  const context = (project: ExtContext["project"], scopes: ExtConfigScope[]): Pick<ExtContext, "scopes" | "project"> => ({ project, scopes });

  test("a task has all three, in the picker's order; several repositories and an account have one", () => {
    expect(allowedScopes(context("listed", ["project", "local", "user"]))).toEqual(["user", "local", "project"]);
    expect(allowedScopes(context("multi-repository", ["user"]))).toEqual(["user"]);
    expect(allowedScopes(context("account", ["user"]))).toEqual(["user"]);
  });

  test("before the core answered, only the account's own", () => {
    expect(allowedScopes(null)).toEqual(["user"]);
  });

  test("a form that cannot use one leaves it out", () => {
    expect(allowedScopes(context("listed", ["user", "local", "project"]), ["user", "project"])).toEqual(["user", "project"]);
  });

  test("why the others are missing is said in every case but the listed one", () => {
    expect(PROJECT_ACCESS_NOTE.listed).toBeNull();
    for (const p of ["account", "not-started", "untrusted", "multi-repository"] as const) expect(PROJECT_ACCESS_NOTE[p]).toBeTruthy();
  });
});

describe("intentConfirm", () => {
  const idle = { turnOpen: false, hasConversation: false, harnessLabel: "Work", email: "a@example.test" };

  test("each intent names what it acts on and what it does", () => {
    expect(intentConfirm({ kind: "reconnect", focus: "docs" }, null)).toMatchObject({ title: "Reconnect “docs”?", confirmLabel: "Reconnect" });
    expect(intentConfirm({ kind: "enable", focus: "docs" }, null)).toEqual({ title: "Switch on “docs”?", description: SERVER_SWITCH_NOTE, confirmLabel: "Switch on" });
    expect(intentConfirm({ kind: "disable", focus: "docs" }, null)).toEqual({ title: "Switch off “docs”?", description: SERVER_SWITCH_NOTE, confirmLabel: "Switch off" });
    expect(intentConfirm({ kind: "install", argument: "a@b" }, null)).toMatchObject({ title: "Install “a@b”?", confirmLabel: "Install" });
    expect(intentConfirm({ kind: "marketplace-add", argument: "o/r" }, null)?.description).toContain("“o/r”");
    expect(intentConfirm({ kind: "login" }, idle)?.description).toContain("Work (now a@example.test)");
    expect(intentConfirm({ kind: "login" }, { ...idle, email: null })?.description).toContain("for Work.");
    expect(intentConfirm({ kind: "login" }, null)?.description).toContain("for this account.");
  });

  test("a reload says what it costs, or that it has to wait", () => {
    const cost = /full price/;
    expect(intentConfirm({ kind: "reload" }, idle)?.description).not.toMatch(cost);
    expect(intentConfirm({ kind: "reload" }, { ...idle, hasConversation: true })?.description).toMatch(cost);
    expect(intentConfirm({ kind: "reload" }, { ...idle, hasConversation: true, turnOpen: true })?.description).toContain("until this turn ends");
  });

  test("nothing to act on is nothing to confirm", () => {
    expect(intentConfirm({ kind: "focus", focus: "docs" }, null)).toBeNull();
    for (const kind of ["reconnect", "enable", "disable", "install", "marketplace-add"] as const) {
      expect(intentConfirm({ kind }, null)).toBeNull();
      expect(intentConfirm({ kind, focus: " ", argument: " " }, null)).toBeNull();
    }
  });

  test("a character that reorders the text is written out", () => {
    expect(intentConfirm({ kind: "install", argument: "a\u202eb" }, null)?.title).toBe("Install “a\\u202eb”?");
  });

  test("every slash command that asks for something gets a confirmation", () => {
    const asked: ClaudeExtIntent[] = [];
    const typed = ["/mcp reconnect docs", "/mcp enable docs", "/mcp disable docs", "/plugin install a@b", "/plugin marketplace add o/r", ...MANAGER_SLASH_COMMANDS.map((c) => c.name)];
    for (const text of typed) {
      openClaudeExt({ scope: { task: "t" }, ...managerSlashTarget(text) });
      const { intent } = getClaudeExtState().open!;
      if (intent) asked.push(intent);
    }
    __forTest.reset();
    expect(asked.map((i) => i.kind)).toEqual(["reconnect", "enable", "disable", "install", "marketplace-add", "login", "reload"]);
    for (const intent of asked) expect(intentConfirm(intent, null)).not.toBeNull();
  });
});
