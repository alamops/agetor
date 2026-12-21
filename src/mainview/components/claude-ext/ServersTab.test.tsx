import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ClaudeExtApiError, api } from "../../lib/api.ts";
import { __forTest, publishClaudeExtChanged, type ClaudeExtIntent } from "../../lib/claude-ext-store.ts";
import { ApiTransitError } from "../../lib/net-retry.ts";
import { CONVERSATION_COST_NOTE, RESTART_SESSION_NOTE, SERVER_SWITCH_NOTE } from "../../lib/claude-ext-view.ts";
import type { ExtChangeResult, ExtScope, Overview, ServerRow, ServersResponse } from "../../../shared/claude-ext.ts";
import { FOLDER, confirms, context, fakeConfirm, fakeDocument, fakeToasts, focus, mount, overview, declineStackQuestion, pendingRow, response, row, stackReplaces, textOf, toastActions, toastMarkup, toasts, until, type Screen } from "./servers-test-host.ts";

fakeConfirm();
const { ServersTab, findServer, strictNote } = await import("./ServersTab.tsx");

const TASK: ExtScope = { task: "t1" };
const CHANGED: ExtChangeResult = { ok: true, waiting: 0, held: false };

let list: ServersResponse | Error;
let sent: [string, ...unknown[]][];
/** What the next change answers with; `CHANGED` unless a test says otherwise. */
let reply: (name: string) => unknown;
let screen: Screen | null;
let restore: (() => void)[];

beforeEach(() => {
  __forTest.reset();
  confirms.asked.length = 0;
  confirms.answer = true;
  sent = [];
  reply = () => CHANGED;
  screen = null;
  restore = [fakeToasts(), fakeDocument()];
  const put = <K extends keyof typeof api>(name: K, fn: unknown) => {
    const was = api[name];
    (api as Record<string, unknown>)[name] = fn;
    restore.push(() => void ((api as Record<string, unknown>)[name] = was));
  };
  put("listClaudeExtServers", async () => {
    if (list instanceof Error) throw list;
    return structuredClone(list);
  });
  for (const name of [
    "toggleClaudeExtServer", "reconnectClaudeExtServer", "removeClaudeExtServer", "signOutClaudeExtServer", "editClaudeExtServer", "addClaudeExtServer",
    "startClaudeExtServerSignIn", "cancelClaudeExtServerSignIn", "approveClaudeExtProjectServer", "rejectClaudeExtProjectServer", "applyClaudeExtChanges", "restartClaudeExtSession", "pickClaudeExtConnector", "checkClaudeExtCensus", "getClaudeExtCensus",
  ] as const) {
    put(name, async (...args: unknown[]) => {
      sent.push([name.replace("ClaudeExt", ""), ...args]);
      const answer = reply(name);
      if (answer instanceof Error) throw answer;
      return answer;
    });
  }
});
afterEach(async () => {
  await screen?.unmount();
  for (const undo of restore.reverse()) undo();
  __forTest.reset();
});

async function open(a: { list: ServersResponse | Error; scope?: ExtScope; overview?: Overview | null; intent?: ClaudeExtIntent | null; done?: () => void }): Promise<Screen> {
  list = a.list;
  const s = await mount(<ServersTab scope={a.scope ?? TASK} overview={a.overview ?? null} intent={a.intent ?? null} onIntentDone={a.done ?? (() => {})} />);
  screen = s;
  await until("the list was read", () => !s.has("claude-ext-servers-loading"));
  return s;
}
const refusal = (code: string, error: string, status = 409) => new ClaudeExtApiError(error, status, { error, code });

describe("the list", () => {
  test("groups rows by source, each with its status, its tool count and the actions the core allows, and no others", async () => {
    const s = await open({
      list: response([
        row("notes", { toolCount: 3, actions: ["disable", "reconnect", "edit", "remove"] }),
        row("plugin:kit:docs", { source: "plugin", sourceLabel: "kit", scope: null, status: "needs-auth", actions: ["disable", "reconnect", "sign-in"] }),
        row("claude.ai Example", { source: "claudeai", sourceLabel: "claude.ai connector", scope: null, status: "disabled", actions: ["enable"] }),
        row("agetor-pipeline", { displayName: "Pipeline step tools", source: "pipeline", sourceLabel: "Pipeline step", scope: null, toolCount: 2 }),
        row("broken", { status: "failed", error: "spawn nope ENOENT", toolCount: 0, actions: ["reconnect"] }),
      ]),
    });
    const groups = s.all("claude-ext-servers-group").map((g) => [g.props["data-source"], s.all("claude-ext-servers-row", g).map((r) => r.props["data-name"])]);
    expect(groups).toEqual([
      ["user", ["notes", "broken"]],
      ["plugin", ["plugin:kit:docs"]],
      ["claudeai", ["claude.ai Example"]],
      ["pipeline", ["agetor-pipeline"]],
    ]);
    const facts = (name: string) => {
      const r = s.row(name);
      const verbs = ["sign-in", "approve", "reject", "reconnect", "edit", "sign-out", "remove", "switch"].filter((v) => s.has(`claude-ext-servers-${v}`, r));
      return [textOf(s.get("claude-ext-servers-status", r)), s.has("claude-ext-servers-tool-count", r) ? textOf(s.get("claude-ext-servers-tool-count", r)) : null, verbs];
    };
    expect(facts("notes")).toEqual(["Connected", "3 tools", ["reconnect", "edit", "remove", "switch"]]);
    expect(facts("plugin:kit:docs")).toEqual(["Needs sign-in", null, ["sign-in", "reconnect", "switch"]]);
    expect(facts("claude.ai Example")).toEqual(["Off", null, ["switch"]]);
    expect(facts("agetor-pipeline")).toEqual(["Connected", "2 tools", []]);
    expect(facts("broken")).toEqual(["Failed", null, ["reconnect"]]);
    expect(textOf(s.row("agetor-pipeline"))).toContain("Pipeline step tools");
    expect(textOf(s.get("claude-ext-servers-row-error", s.row("broken")))).toBe("spawn nope ENOENT");
  });

  test("a hidden connector says which plugin runs instead, and whether the user chose it", async () => {
    const hidden = (picked: boolean) => ({ plugin: "kit", server: "plugin:kit:docs", picked });
    const s = await open({
      list: response([
        row("claude.ai A", { source: "claudeai", status: "hidden", hidden: hidden(false) }),
        row("claude.ai B", { source: "claudeai", status: "hidden", hidden: hidden(true) }),
      ]),
    });
    const why = (name: string) => textOf(s.get("claude-ext-servers-hidden-reason", s.row(name)));
    expect(why("claude.ai A")).toStartWith("Hidden, because the plugin “kit” offers the same server");
    expect(why("claude.ai A")).toContain("plugin:kit:docs");
    expect(why("claude.ai B")).toStartWith("You chose to hide it, because");
  });

  test("the switch says it applies to this repository on this account everywhere, and is absent for an account", async () => {
    const s = await open({ list: response([row("notes", { actions: ["disable"] })]) });
    const sw = s.get("claude-ext-servers-switch");
    expect(sw.props["aria-label"]).toBe(`notes on or off. ${SERVER_SWITCH_NOTE}`);
    expect(sw.props["aria-checked"]).toBe(true);
    expect(textOf(s.get("claude-ext-servers-switch-note"))).toContain("this repository on this account");
    await s.unmount();
    const account = await open({ scope: { harness: "claude-work" }, list: response([row("notes", { actions: ["reconnect"] })], { context: context({ taskId: null, project: "account", scopes: ["user"], answeredBy: "child" }) }) });
    expect(account.has("claude-ext-servers-switch")).toBe(false);
    expect(textOf(account.get("claude-ext-servers-project-note"))).toBe("Open this from a task to see what its repository adds.");
  });

  test("a 200-character name is cut, and its whole text is in the title", async () => {
    const name = "n".repeat(200);
    const s = await open({ list: response([row(name, { actions: ["remove"] })]) });
    const label = s.row(name).children[0] as ReturnType<Screen["get"]>;
    const found: Record<string, unknown>[] = [];
    (function look(n: typeof label) {
      if (n.props.title === name) found.push(n.props);
      n.children.forEach((c) => "type" in c && look(c));
    })(label);
    expect(found).toHaveLength(1);
    // A sentence or a question has room for part of it.
    await s.press("claude-ext-servers-remove", s.row(name));
    expect(confirms.asked[0]!.title).toBe(`Remove “${"n".repeat(79)}…”?`);
    expect(found[0]!.className).toContain("truncate");
  });
});

describe("states", () => {
  const html = (read: object, over?: Overview) => {
    __forTest.seedRead(TASK, "servers", read);
    return renderToStaticMarkup(<ServersTab scope={TASK} overview={over ?? null} intent={null} onIntentDone={() => {}} />);
  };
  test("loading, then empty", () => {
    expect(html({ loading: true })).toContain("Loading servers…");
    const empty = html({ data: response([]) });
    expect(empty).toContain('data-testid="claude-ext-servers-empty"');
    expect(empty).toContain('data-testid="claude-ext-servers-add-open"');
  });
  test("a list that could not be read shows the core's message and can be read again", async () => {
    const s = await open({ list: refusal("ext-cli-too-old", "This needs Claude Code 2.1.348 or newer; this account has 2.1.200.") });
    expect(textOf(s.get("claude-ext-servers-error"))).toContain("this account has 2.1.200");
    list = response([row("notes")]);
    await s.press("claude-ext-servers-retry");
    await until("the row", () => s.has("claude-ext-servers-row"));
  });
  test("a list that could not be read again stays, marked as old", () => {
    const markup = html({ data: response([row("notes")]), error: new Error("The session ended.") });
    expect(markup).toContain('data-name="notes"');
    expect(markup).toContain("This list may be out of date. The session ended.");
  });
  test("a host that cannot answer offers a restart and no actions", async () => {
    const s = await open({ list: refusal("ext-unsupported", "old host"), overview: overview({ supported: false }) });
    expect(textOf(s.get("claude-ext-servers-unsupported"))).toContain("Restart session to manage");
    expect(s.text()).toContain(RESTART_SESSION_NOTE);
    expect(s.has("claude-ext-servers-add-open")).toBe(false);
    await s.press("claude-ext-servers-restart");
    expect(confirms.asked[0]!.text).toBe(RESTART_SESSION_NOTE);
    expect(sent).toEqual([["restartSession", "t1"]]);
  });
  test("a strict session shows why, per reason, and that nobody runs is not called a started session", async () => {
    expect(strictNote("claude-too-old", "2.1.300", true)).toContain("Claude Code 2.1.300 cannot hold back");
    expect(strictNote("unreadable", null, true)).toContain("could not be read");
    expect(strictNote("error", null, true)).toContain("could not check");
    for (const reason of ["unreadable", "claude-too-old", "error"] as const) {
      expect(strictNote(reason, null, true)).toContain("the session was started with no MCP servers");
      expect(strictNote(reason, null, false)).not.toMatch(/was started|restart the session/i);
    }
    const s = await open({ list: response([], { strict: "unreadable" }) });
    expect(s.get("claude-ext-servers-strict").props).toMatchObject({ role: "alert", "data-reason": "unreadable" });
    expect(s.has("claude-ext-servers-restart")).toBe(true);
  });
  test("a server that runs although it was held, and a hold that is switched off, are said", async () => {
    const s = await open({ list: response([pendingRow("odd", {}, { status: "connected", violation: true })], { holdOff: true }) });
    expect(textOf(s.get("claude-ext-servers-violation"))).toContain("“odd”");
    expect(textOf(s.get("claude-ext-servers-status"))).toBe("Running without approval");
    expect(s.has("claude-ext-servers-hold-off")).toBe(true);
  });
  test("a waiting server says that it starts anyway only while the hold is switched off", async () => {
    for (const holdOff of [true, false]) {
      const s = await open({ list: response([pendingRow("odd")], { holdOff }) });
      expect(textOf(s.row("odd")).includes("AGETOR_CLAUDE_EXT_HOLD=0")).toBe(holdOff);
      await s.unmount();
      __forTest.reset();
    }
    screen = null;
  });
  for (const [project, text] of [["untrusted", "Trust this folder first"], ["not-started", "Start the task once"], ["multi-repository", "several repositories"]] as const) {
    test(`${project}: says why the repository's servers are missing`, async () => {
      const s = await open({ list: response([], { context: context({ project, scopes: ["user"] }) }) });
      expect(textOf(s.get("claude-ext-servers-project-note"))).toContain(text);
    });
  }
});

describe("the repository's own servers", () => {
  test("a pending one comes first, with its folder and its entry as written in the file; Approve and Reject send what was shown", async () => {
    const s = await open({ list: response([pendingRow("running", { state: "approved", entry: undefined }, { status: "connected", actions: ["reject"] }), pendingRow("docs")]) });
    expect(s.all("claude-ext-servers-row").map((r) => r.props["data-name"])).toEqual(["docs", "running"]);
    expect(textOf(s.get("claude-ext-servers-decision-folder"))).toBe(FOLDER);
    expect(JSON.parse(textOf(s.get("claude-ext-servers-decision-entry")))).toEqual({ command: "node", args: ["srv.js"], env: { TOKEN: "plain-in-file" } });
    expect(textOf(s.get("claude-ext-servers-decision-when"))).toBe("Once approved, it connects at once.");
    reply = () => ({ ...CHANGED, connects: "now", status: "connected" });
    await s.press("claude-ext-servers-approve", s.row("docs"));
    expect(confirms.asked).toEqual([]);
    expect(sent).toEqual([["approveProjectServer", TASK, "docs", { folder: FOLDER, fingerprint: "fp-docs" }]]);
    expect(toasts.map((t) => [t.kind, t.title])).toEqual([["success", "“docs” is approved and connected"]]);
    reply = () => ({ ...CHANGED, connects: null });
    await s.press("claude-ext-servers-reject", s.row("docs"));
    expect(sent[1]).toEqual(["rejectProjectServer", TASK, "docs", { folder: FOLDER, fingerprint: "fp-docs" }]);
  });
  test("an approval that starts the server at once is called connected only when its status says so", async () => {
    const cases = [
      [{ status: "connected" }, ["success", "“docs” is approved and connected"]],
      [{ status: "pending" }, ["success", "“docs” is approved. It is starting"]],
      [{ status: "disabled" }, ["success", "“docs” is approved. It is switched off, so it does not start"]],
      [{ status: "failed", error: "spawn node ENOENT" }, ["error", "“docs” is approved, but did not connect"]],
      [{ status: "failed" }, ["error", "“docs” is approved, but did not connect"]],
      [{ status: "needs-auth" }, ["warning", "“docs” is approved. It needs a sign-in"]],
      [{ status: null }, ["info", "“docs” is approved"]],
      [{}, ["info", "“docs” is approved"]],
      // Something to know: it stays, as with every other status.
      [{ status: null, note: "Backup did not get it." }, ["warning", "“docs” is approved"]],
    ] as const;
    for (const [answer, told] of cases) {
      const s = await open({ list: response([pendingRow("docs")]) });
      toasts.length = 0;
      reply = () => ({ ...CHANGED, connects: "now", ...answer });
      await s.press("claude-ext-servers-approve");
      expect([toasts[0]?.kind, toasts[0]?.title]).toEqual([...told]);
      await s.unmount();
      __forTest.reset();
    }
    screen = null;
  });
  test("approved, it needs a sign-in: the toast stays and its Sign in begins the sign-in in the row", async () => {
    const s = await open({ list: response([pendingRow("docs")]) });
    reply = (name) => (name === "approveClaudeExtProjectServer" ? { ...CHANGED, connects: "now", status: "needs-auth", note: "Backup did not get it.\nApprove it there." } : { authUrl: "https://auth.example.com/a", callbackExpected: true, requiresUserAction: true, expiresAt: Date.now() + 60_000 });
    await s.press("claude-ext-servers-approve");
    expect(toasts[0]).toMatchObject({ kind: "warning", stays: true });
    expect(toastMarkup[0]).toBe('<span class="whitespace-pre-line break-words">Backup did not get it.\nApprove it there.</span>');
    expect(toastActions.map((a) => a.label)).toEqual(["Sign in"]);
    toastActions[0]!.press();
    await until("the sign-in began", () => sent.some(([n]) => n === "startServerSignIn"));
    expect(sent.at(-1)).toEqual(["startServerSignIn", TASK, "docs"]);
  });
  test("the same name in two folders: the decision is about the folder it was taken on", async () => {
    const s = await open({ list: response([pendingRow("docs"), pendingRow("docs", { folder: "/repos", fingerprint: "fp-parent" })]) });
    const outer = s.all("claude-ext-servers-row")[1]!;
    await s.press("claude-ext-servers-approve", outer);
    expect(sent[0]![3]).toEqual({ folder: "/repos", fingerprint: "fp-parent" });
  });
  test("a character that hides text in the entry is written out", async () => {
    const s = await open({ list: response([pendingRow("docs", { entry: { command: "no\u200bde\u202e" } })]) });
    expect(textOf(s.get("claude-ext-servers-decision-entry"))).toContain("no\\u200bde\\u202e");
  });
  test("a changed one says so, and says whether the approved copy runs", async () => {
    const s = await open({
      list: response([
        pendingRow("held", { state: "changed" }, { status: "held-changed" }),
        pendingRow("up", { state: "changed" }, { status: "connected" }),
      ]),
    });
    expect(textOf(s.get("claude-ext-servers-decision", s.row("held")))).toContain("changed after you decided about it, so it is not started");
    expect(textOf(s.get("claude-ext-servers-decision", s.row("up")))).toContain("The approved one keeps running");
  });
  test("one that cannot connect live says it loads after Restart session", async () => {
    const s = await open({ list: response([pendingRow("vars", { liveConnect: false })], { context: context({ hasConversation: true }) }) });
    expect(textOf(s.get("claude-ext-servers-decision-when"))).toBe("Once approved, it loads after “Restart session”.");
    reply = () => ({ ...CHANGED, connects: "restart" });
    await s.press("claude-ext-servers-approve");
    // It changes nothing in this conversation, so there is no price to agree to.
    expect(confirms.asked).toEqual([]);
    expect(toasts[0]!.title).toContain("It loads after “Restart session”");
  });
  test("one whose account's own arguments keep project servers out says so, and offers no restart", async () => {
    const s = await open({ list: response([pendingRow("vars", { liveConnect: false })]) });
    reply = () => ({ ...CHANGED, connects: "not-in-session" });
    await s.press("claude-ext-servers-approve");
    expect(toasts[0]!.title).toBe("“vars” is approved. It does not load in this account’s sessions: their Claude arguments start them with no project servers");
    expect(toasts[0]!.title).not.toContain("Restart");
  });
  test("on a session with a conversation the confirmation names the price, and No sends nothing", async () => {
    const s = await open({ list: response([pendingRow("docs")], { context: context({ hasConversation: true }) }) });
    confirms.answer = false;
    await s.press("claude-ext-servers-approve");
    expect(confirms.asked[0]!.title).toBe("Approve “docs”?");
    expect(confirms.asked[0]!.text).toContain(CONVERSATION_COST_NOTE);
    expect(sent).toEqual([]);
    confirms.answer = true;
    await s.press("claude-ext-servers-approve");
    expect(sent.map((c) => c[0])).toEqual(["approveProjectServer"]);
  });
  test("while a turn runs it says it connects when this turn ends, before and after", async () => {
    const s = await open({ list: response([pendingRow("docs")], { context: context({ turnOpen: true }) }) });
    expect(textOf(s.get("claude-ext-servers-decision-when"))).toBe("Once approved, it connects when this turn ends.");
    reply = () => ({ ...CHANGED, connects: "turn-end", waiting: 1 });
    await s.press("claude-ext-servers-approve");
    expect(toasts[0]!).toMatchObject({ kind: "success", title: "“docs” is approved. It connects when this turn ends" });
  });
  test("approved but not connected, and a definition that changed meanwhile, are said in the core's words", async () => {
    const s = await open({ list: response([pendingRow("docs")]) });
    reply = () => ({ ...CHANGED, connects: "now", error: "spawn node ENOENT" });
    await s.press("claude-ext-servers-approve");
    expect(toasts[0]).toEqual({ kind: "error", title: "“docs” is approved, but did not connect", text: "spawn node ENOENT", stays: true });
    reply = () => refusal("ext-changed", "The file changed.");
    await s.press("claude-ext-servers-approve");
    expect(toasts[1]).toMatchObject({ kind: "error", title: "“docs” was not approved", text: "The file changed." });
  });
  test("approving a rejected one shows what the file says now, not what still runs, and sends that one's fingerprint", async () => {
    const rejected = pendingRow("docs", { state: "rejected", fingerprint: "fp-v2", entry: { type: "http", url: "https://a.example", headersHelper: "run-v2" } }, { status: "connected", actions: ["approve"], config: { command: "run-v1" } });
    const s = await open({ list: response([rejected]) });
    expect(s.has("claude-ext-servers-decision")).toBe(false);
    confirms.answer = false;
    await s.press("claude-ext-servers-approve");
    expect(confirms.asked[0]!.text).toContain("run-v2");
    expect(confirms.asked[0]!.text).toContain(FOLDER);
    expect(confirms.asked[0]!.text).toContain("runs the program in “headersHelper” on this computer");
    expect(confirms.asked[0]!.text).not.toContain("run-v1");
    expect(sent).toEqual([]);
    confirms.answer = true;
    await s.press("claude-ext-servers-approve");
    expect(sent).toEqual([["approveProjectServer", TASK, "docs", { folder: FOLDER, fingerprint: "fp-v2" }]]);
  });
  test("one whose entry did not come is not approved unseen", async () => {
    const s = await open({ list: response([pendingRow("docs", { state: "rejected", entry: undefined }, { status: "rejected", actions: ["approve"], config: { command: "run-v1" } })]) });
    await s.press("claude-ext-servers-approve");
    expect([confirms.asked, sent]).toEqual([[], []]);
    expect(toasts[0]).toMatchObject({ kind: "error", title: "“docs” was not approved" });
    expect(toasts[0]!.text).toContain("cannot be approved from here");
  });
  test("taking back an approval is asked; rejecting a new one is not", async () => {
    const s = await open({ list: response([pendingRow("ok", { state: "approved", entry: undefined }, { status: "connected", actions: ["reject"] }), pendingRow("new")]) });
    await s.press("claude-ext-servers-reject", s.row("new"));
    expect(confirms.asked).toEqual([]);
    confirms.answer = false;
    await s.press("claude-ext-servers-reject", s.row("ok"));
    expect(confirms.asked).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });
});

describe("actions", () => {
  test("switching off is done at once without a conversation, and asked for its price with one", async () => {
    const s = await open({ list: response([row("notes", { actions: ["disable"] })]) });
    await s.press("claude-ext-servers-switch");
    expect([confirms.asked.length, sent]).toEqual([0, [["toggleServer", "t1", "notes", false]]]);
    await s.unmount();
    const busy = await open({ list: response([row("notes", { status: "disabled", actions: ["enable"] })], { context: context({ hasConversation: true }) }) });
    confirms.answer = false;
    await busy.press("claude-ext-servers-switch");
    expect(confirms.asked[0]!.text).toBe(`${SERVER_SWITCH_NOTE} ${CONVERSATION_COST_NOTE}`);
    expect(sent).toHaveLength(1);
  });
  test("a note on a change stays on screen", async () => {
    const s = await open({ list: response([row("notes", { actions: ["disable"] })]) });
    reply = () => ({ ...CHANGED, note: "It is off on Backup only." });
    await s.press("claude-ext-servers-switch");
    expect(toasts).toEqual([{ kind: "warning", title: "“notes” is off", text: "It is off on Backup only.", stays: true }]);
  });
  test("a change the stack's copy did not bring everywhere says so once: in the core's words, or in the tab's when it gave none", async () => {
    const s = await open({ list: response([row("notes", { actions: ["disable"] })]) });
    const kept = [{ harnessId: "h2", label: "Backup", kind: "setting" as const, text: "mcpServers.notes" }];
    reply = () => ({ ...CHANGED, mirrored: false, kept, note: "Backup did not get it: it kept its own notes." });
    await s.press("claude-ext-servers-switch");
    reply = () => ({ ...CHANGED, mirrored: false, kept });
    await s.press("claude-ext-servers-switch");
    expect(toasts.map((t) => [t.title, t.text])).toEqual([
      ["“notes” is off", "Backup did not get it: it kept its own notes."],
      ["“notes” is off", "It was not copied to every account of the stack. Backup kept its own setting mcpServers.notes."],
    ]);
  });
  test("a change whose answer was lost names what it was about", async () => {
    const s = await open({
      list: response([
        row("notes", { source: "local", sourceLabel: "Only me, this repository", scope: "local", actions: ["disable", "reconnect", "remove", "sign-out"] }),
        pendingRow("proj"),
      ], { context: context({ hasConversation: false }) }),
      overview: overview({ waitingChanges: 1 }),
    });
    reply = () => new ApiTransitError("in transit");
    for (const id of ["switch", "reconnect", "sign-out", "remove"]) await s.press(`claude-ext-servers-${id}`, s.row("notes"));
    await s.press("claude-ext-servers-approve", s.row("proj"));
    await s.press("claude-ext-servers-reject", s.row("proj"));
    expect(toasts.map((t) => t.title)).toEqual([
      "“notes” may or may not have been switched off.",
      "“notes” may or may not have been reconnected.",
      "The sign-in of “notes” may or may not have been removed.",
      "“notes” may or may not have been removed.",
      "“proj” may or may not have been approved.",
      "“proj” may or may not have been rejected.",
    ]);
  });
  test("what others named is written out in the questions, where it would hide or reorder the text", async () => {
    confirms.answer = false;
    const s = await open({
      list: response([row("docs", { sourceLabel: "/repo\u202e", own: true, actions: ["remove", "sign-out"] })], { context: context({ harnessLabel: "Wo\u202erk" }) }),
    });
    await s.press("claude-ext-servers-remove");
    await s.press("claude-ext-servers-sign-out");
    expect(confirms.asked.map((a) => a.text)).toEqual([
      "Its entry in “/repo\\u202e” on Wo\\u202erk is deleted. Its sign-in and client secret go with it.",
      "Sessions of Wo\\u202erk cannot use it until you sign in again.",
    ]);
  });
  test("a change that goes on as a job keeps the row busy until the job ends", async () => {
    let state: object = { state: "running" };
    let looks = 0;
    __forTest.setApi({ getClaudeExtOverview: async () => overview(), getClaudeExtJob: async () => (looks++, state) as never });
    const s = await open({ list: response([row("notes", { actions: ["disable", "reconnect"] })]) });
    reply = () => ({ pending: true, jobId: "j1" });
    await s.press("claude-ext-servers-reconnect");
    publishClaudeExtChanged({ type: "claude_ext_changed", harnessId: "claude-work", taskId: "t1" });
    await until("a look at the job", () => looks > 0);
    expect(s.row("notes").props["aria-busy"]).toBe(true);
    expect(s.get("claude-ext-servers-switch").props["aria-disabled"]).toBe(true);
    state = { state: "done", result: { ok: true, status: "connected" } };
    publishClaudeExtChanged({ type: "claude_ext_changed", harnessId: "claude-work", taskId: "t1" });
    await until("the end", () => toasts.length > 0);
    expect(toasts[0]!.title).toBe("“notes” is connected");
    await until("the row is free", () => s.row("notes").props["aria-busy"] === undefined);
  });
  test("a reconnect that did not connect is not called done", async () => {
    const s = await open({ list: response([row("notes", { actions: ["reconnect"] })]) });
    reply = () => ({ ok: true, status: "failed", error: "connection refused" });
    await s.press("claude-ext-servers-reconnect");
    reply = () => ({ ok: true, status: "needs-auth" });
    await s.press("claude-ext-servers-reconnect");
    expect(toasts.map((t) => [t.kind, t.title, t.text])).toEqual([["error", "“notes” did not connect", "connection refused"], ["warning", "“notes” needs a sign-in", ""]]);
  });
  test("remove asks, names where it is stored, and removes it there", async () => {
    const s = await open({ list: response([row("notes", { source: "local", sourceLabel: "Only me, this repository", scope: "local", actions: ["remove"] })]) });
    await s.press("claude-ext-servers-remove");
    expect(confirms.asked[0]).toMatchObject({ title: "Remove “notes”?", destructive: true });
    expect(confirms.asked[0]!.text).toContain("Only me, this repository");
    expect(sent).toEqual([["removeServer", TASK, "notes", "local", false]]);
  });
  describe("forms", () => {
    const stored = (name: string) => row(name, { config: { command: name }, actions: ["edit"] });
    const command = "claude-ext-servers-edit-command";
    test("edit opens the form in the row; another Edit and Add server wait for it and say why", async () => {
      const s = await open({ list: response([stored("notes"), stored("docs")]) });
      await s.press("claude-ext-servers-edit", s.row("notes"));
      await s.type(command, "typed");
      const others = [s.get("claude-ext-servers-edit", s.row("docs")), s.get("claude-ext-servers-add-open")];
      for (const b of others) expect(b.props).toMatchObject({ "aria-disabled": true, title: "Save or cancel the open form first" });
      await s.press("claude-ext-servers-edit", s.row("docs"));
      await s.press("claude-ext-servers-add-open");
      expect([s.has("claude-ext-servers-add-panel"), s.has(command, s.row("docs"))]).toEqual([false, false]);
      expect(s.get(command, s.row("notes")).props.value).toBe("typed");
      await s.press("claude-ext-servers-edit-cancel");
      await s.press("claude-ext-servers-edit", s.row("docs"));
      expect(s.get(command, s.row("docs")).props.value).toBe("docs");
    });
    test("Edit waits for the add panel too", async () => {
      const s = await open({ list: response([stored("notes")]) });
      await s.press("claude-ext-servers-add-open");
      await s.type("claude-ext-servers-add-name", "typed");
      await s.press("claude-ext-servers-edit", s.row("notes"));
      await s.press("claude-ext-servers-add-open");
      expect(s.has(command)).toBe(false);
      expect(s.get("claude-ext-servers-add-name").props.value).toBe("typed");
    });
    test("a row that left the list takes its form with it, and the other buttons work again", async () => {
      const s = await open({ list: response([stored("notes"), stored("docs")]) });
      await s.press("claude-ext-servers-edit", s.row("notes"));
      list = response([stored("docs")]);
      publishClaudeExtChanged({ type: "claude_ext_changed", taskId: "t1" } as never);
      await until("the row is gone", () => s.all("claude-ext-servers-row").length === 1);
      await s.press("claude-ext-servers-add-open");
      expect(s.has("claude-ext-servers-add-panel")).toBe(true);
    });
    test("nor does the form come back when the row does", async () => {
      const s = await open({ list: response([stored("notes"), stored("docs")]) });
      await s.press("claude-ext-servers-edit", s.row("notes"));
      expect(s.has("claude-ext-servers-edit-form")).toBe(true);
      for (const rows of [["docs"], ["notes", "docs"]]) {
        list = response(rows.map((n) => stored(n)));
        publishClaudeExtChanged({ type: "claude_ext_changed", taskId: "t1" } as never);
        await until("the list was read again", () => s.all("claude-ext-servers-row").length === rows.length);
      }
      expect(s.has("claude-ext-servers-edit-form")).toBe(false);
    });
    test("each way to add keeps what was typed while another is looked at", async () => {
      const s = await open({ list: response([]) });
      await s.press("claude-ext-servers-add-open");
      const shownMode = () => ["add", "paste", "connector"].filter((m) => s.all("claude-ext-servers-add-panel")[0]!.children.some((c) => "type" in c && c.props.hidden === false && s.has(`claude-ext-servers-${m}-form`, c)));
      expect(shownMode()).toEqual(["add"]);
      await s.type("claude-ext-servers-add-name", "typed");
      await s.press("claude-ext-servers-add-mode-paste");
      expect(shownMode()).toEqual(["paste"]);
      await s.type("claude-ext-servers-paste-text", "pasted");
      await s.press("claude-ext-servers-add-mode-connector");
      await s.type("claude-ext-servers-connector-name", "conn");
      await s.press("claude-ext-servers-add-mode-form");
      expect(shownMode()).toEqual(["add"]);
      expect(["add-name", "paste-text", "connector-name"].map((f) => s.get(`claude-ext-servers-${f}`).props.value)).toEqual(["typed", "pasted", "conn"]);
    });
    test("while one is added the way cannot be changed, so its answer is seen", async () => {
      const s = await open({ list: response([]) });
      await s.press("claude-ext-servers-add-open");
      await s.type("claude-ext-servers-add-name", "docs");
      await s.type("claude-ext-servers-add-command", "npx");
      let end!: (e: Error) => void;
      reply = () => new Promise((_ok, no) => (end = no));
      await s.submit("claude-ext-servers-add-form");
      expect(s.get("claude-ext-servers-add-mode-paste").props.disabled).toBe(true);
      end(refusal("ext-claude-failed", "No."));
      await until("it was told", () => s.has("claude-ext-servers-add-error"));
      expect(s.get("claude-ext-servers-add-mode-paste").props.disabled).toBeFalsy();
    });
    test("closing a form gives the focus back to what opened it", async () => {
      const s = await open({ list: response([stored("notes")]) });
      await s.press("claude-ext-servers-add-open");
      s.focus("claude-ext-servers-paste-cancel");
      await s.press("claude-ext-servers-paste-cancel");
      expect(focus.on?.props["data-testid"]).toBe("claude-ext-servers-add-open");
      const edit = s.get("claude-ext-servers-edit", s.row("notes"));
      await s.press("claude-ext-servers-edit", s.row("notes"));
      s.focus(command);
      await s.submit("claude-ext-servers-edit-form");
      expect([s.has(command), focus.on === edit]).toEqual([false, true]);
    });
    test("so does a sign-in; one that ended by itself leaves the focus where the user is, or in its row", async () => {
      const signs = (status: "needs-auth" | "connected") => response([row("docs", { status, actions: status === "connected" ? [] : ["sign-in"] }), row("other", { status: "connected" })]);
      reply = () => ({ authUrl: "https://auth.example.com/", callbackExpected: true, requiresUserAction: true, expiresAt: Date.now() + 60_000 });
      const s = await open({ list: signs("needs-auth") });
      const flow = "claude-ext-servers-sign-in-flow";
      const button = s.get("claude-ext-servers-sign-in");
      await s.press("claude-ext-servers-sign-in");
      s.focus(`${flow}-cancel`);
      await s.press(`${flow}-cancel`);
      expect([s.has(flow), focus.on === button]).toEqual([false, true]);
      const connects = async () => {
        list = signs("connected");
        publishClaudeExtChanged({ type: "claude_ext_changed", taskId: "t1" } as never);
        await until("it is connected", () => !s.has(flow));
      };
      const started = reply;
      reply = (name) => (name === "reconnectClaudeExtServer" ? { ok: true, status: "connected" } : { ...(started(name) as object), callbackExpected: false });
      await s.press("claude-ext-servers-sign-in");
      s.focus(`${flow}-finished`);
      // The list still has the old state, and its "Sign in" is about to go.
      await s.press(`${flow}-finished`);
      expect([s.has(flow), focus.on === s.row("docs")]).toEqual([false, true]);
      reply = started;
      await s.press("claude-ext-servers-sign-in");
      s.focus(`${flow}-copy`);
      await connects();
      expect(focus.on === s.row("docs")).toBe(true);
      list = signs("needs-auth");
      publishClaudeExtChanged({ type: "claude_ext_changed", taskId: "t1" } as never);
      await until("it can be signed in to again", () => s.has("claude-ext-servers-sign-in"));
      await s.press("claude-ext-servers-sign-in");
      s.focus("claude-ext-servers-add-open");
      await connects();
      expect(focus.on?.props["data-testid"]).toBe("claude-ext-servers-add-open");
    });
  });
  test("a plugin's dropped server: the chosen connector is stored", async () => {
    const s = await open({ list: response([row("plugin:kit:docs", { source: "plugin", sourceLabel: "kit", status: "unidentified", candidates: ["claude.ai A", "claude.ai B"], actions: ["pick-connector"] })]) });
    expect(s.get("claude-ext-servers-pick").props["aria-disabled"]).toBe(true);
    await s.type("claude-ext-servers-pick-select", "claude.ai B");
    reply = () => ({ census: null });
    await s.press("claude-ext-servers-pick");
    expect(sent).toEqual([["pickConnector", TASK, { server: "plugin:kit:docs", connector: "claude.ai B" }]]);
  });
  test("while the choice is saved, the connector list keeps the keyboard focus and takes no other choice", async () => {
    const s = await open({ list: response([row("plugin:kit:docs", { source: "plugin", sourceLabel: "kit", status: "unidentified", candidates: ["claude.ai A", "claude.ai B"], actions: ["pick-connector"] })]) });
    await s.type("claude-ext-servers-pick-select", "claude.ai B");
    let answer!: (v: unknown) => void;
    reply = () => new Promise((ok) => (answer = ok));
    await s.press("claude-ext-servers-pick");
    await until("the choice is being saved", () => textOf(s.get("claude-ext-servers-pick")) === "Saving…");
    const select = () => s.get("claude-ext-servers-pick-select").props;
    expect([select().disabled, select()["aria-disabled"]]).toEqual([undefined, true]);
    await s.type("claude-ext-servers-pick-select", "claude.ai A");
    expect(select().value).toBe("claude.ai B");
    answer({ census: null });
    await until("it was saved", () => toasts.length === 1);
    expect(select()["aria-disabled"]).toBeUndefined();
  });
  test("the duplicate check says what it found", async () => {
    const s = await open({ list: response([]) });
    expect(textOf(s.get("claude-ext-servers-census"))).toContain("were not compared with your plugins yet");
    reply = () => ({ census: { checkedAt: 1, hidden: [{}], unidentified: [], connectors: [] } });
    await s.press("claude-ext-servers-census-check");
    expect(toasts[0]!.title).toBe("One duplicate connector is hidden");
  });
});

describe("a connector hidden for a plugin's server", () => {
  const census = (hidden: { connector: string; server: string; picked: boolean }[]) => ({ census: { checkedAt: 1, hidden: hidden.map((h) => ({ plugin: "kit", ...h })), unidentified: [], connectors: [] } });
  const picked = (over: Partial<ServerRow> = {}) =>
    row("claude.ai A", { source: "claudeai", sourceLabel: "claude.ai connector", scope: null, status: "hidden", hidden: { plugin: "kit", server: "plugin:kit:docs", picked: true }, candidates: ["claude.ai A", "claude.ai B"], actions: ["pick-connector", "clear-pick"], ...over });

  test("another connector is hidden instead: the choice is about the plugin's server, not the connector's row", async () => {
    const s = await open({ list: response([picked()]) });
    expect(textOf(s.get("claude-ext-servers-pick"))).toBe("Hide that one instead");
    // The one hidden now is no new choice.
    expect(s.get("claude-ext-servers-pick").props["aria-disabled"]).toBe(true);
    await s.type("claude-ext-servers-pick-select", "claude.ai B");
    reply = () => ({ census: null });
    await s.press("claude-ext-servers-pick");
    expect(sent).toEqual([["pickConnector", TASK, { server: "plugin:kit:docs", connector: "claude.ai B" }]]);
    expect(toasts.map((t) => t.title)).toEqual(["“claude.ai B” is hidden from the next session"]);
  });
  test("another connector hidden instead of one picked for several plugin servers moves every one of them", async () => {
    const s = await open({ list: response([picked({ pickedFor: ["plugin:kit:docs", "plugin:desk:api"] })]) });
    await s.type("claude-ext-servers-pick-select", "claude.ai B");
    reply = () => ({ census: null });
    await s.press("claude-ext-servers-pick");
    await until("it was told", () => toasts.length === 1);
    expect(sent.map(([n, , b]) => [n, b])).toEqual([
      ["pickConnector", { server: "plugin:kit:docs", connector: "claude.ai B" }],
      ["pickConnector", { server: "plugin:desk:api", connector: "claude.ai B" }],
    ]);
    expect(toasts[0]).toMatchObject({ kind: "success", title: "“claude.ai B” is hidden from the next session" });
  });
  test("a move that stops part way says so", async () => {
    const s = await open({ list: response([picked({ pickedFor: ["plugin:kit:docs", "plugin:desk:api"] })]) });
    await s.type("claude-ext-servers-pick-select", "claude.ai B");
    reply = () => (sent.length === 2 ? refusal("ext-failed", "No.") : { census: null });
    await s.press("claude-ext-servers-pick");
    await until("it was told", () => toasts.length === 1);
    expect(sent.length).toBe(2);
    expect(toasts[0]).toMatchObject({ kind: "error", title: "The choice was saved for some of the plugin servers only", text: "No." });
  });
  test("a move the user called off after a part of it, at the question about the stack's other accounts, says what was saved", async () => {
    const s = await open({ list: response([picked({ pickedFor: ["plugin:kit:docs", "plugin:desk:api"] })]) });
    await s.type("claude-ext-servers-pick-select", "claude.ai B");
    reply = () => (sent.length === 2 ? stackReplaces() : { census: null });
    await s.press("claude-ext-servers-pick");
    await declineStackQuestion();
    await until("it was told", () => toasts.length === 1);
    expect(toasts[0]).toEqual({
      kind: "warning", title: "The choice was saved for some of the plugin servers only", text: "Saved for plugin:kit:docs. Not for plugin:desk:api.", stays: true,
    });
  });
  test("a choice taken back for a part of the plugin servers says so, whether the rest failed or was called off", async () => {
    const s = await open({ list: response([picked({ pickedFor: ["plugin:kit:docs", "plugin:desk:api"] })]) });
    reply = () => (sent.length === 2 ? refusal("ext-failed", "No.") : { census: null });
    await s.press("claude-ext-servers-clear-pick");
    await until("it was told", () => toasts.length === 1);
    expect(toasts[0]).toMatchObject({ kind: "error", title: "The choice was taken back for some of the plugin servers only", text: "No." });
    toasts.length = 0;
    sent.length = 0;
    reply = () => (sent.length === 2 ? stackReplaces() : { census: null });
    await s.press("claude-ext-servers-clear-pick");
    await declineStackQuestion();
    await until("it was told", () => toasts.length === 1);
    expect(toasts[0]).toEqual({
      kind: "warning", title: "The choice was taken back for some of the plugin servers only", text: "Taken back for plugin:kit:docs. Not for plugin:desk:api.", stays: true,
    });
  });
  test("Show it again takes the choice back, for the plugin's server it was made for", async () => {
    const s = await open({ list: response([picked()]) });
    reply = () => ({ census: null });
    await s.press("claude-ext-servers-clear-pick");
    await until("it was sent", () => toasts.length === 1);
    expect(sent).toEqual([["pickConnector", TASK, { server: "plugin:kit:docs", connector: null }]]);
    expect(toasts[0]).toMatchObject({ kind: "success", title: "“claude.ai A” is shown again from the next session" });
  });
  test("a connector still running that the user chose to hide: said, and taken back for every server the check names", async () => {
    const running = row("claude.ai A", { source: "claudeai", sourceLabel: "claude.ai connector", scope: null, actions: ["disable", "clear-pick"] });
    const s = await open({ list: response([running]) });
    expect(textOf(s.get("claude-ext-servers-picked-running"))).toContain("You chose to hide this connector");
    expect(s.has("claude-ext-servers-pick")).toBe(false);
    reply = (name) => (name === "getClaudeExtCensus"
      ? census([{ connector: "claude.ai A", server: "plugin:kit:docs", picked: true }, { connector: "claude.ai A", server: "plugin:kit:mail", picked: false }, { connector: "claude.ai B", server: "plugin:kit:wiki", picked: true }])
      : { census: null });
    await s.press("claude-ext-servers-clear-pick");
    await until("it was told", () => toasts.length === 1);
    // The check is a look: it carries the read lane's signal.
    expect(sent.map(([n, , b]) => [n, b ?? null])).toEqual([["getCensus", { signal: expect.any(AbortSignal) }], ["pickConnector", { server: "plugin:kit:docs", connector: null }]]);
    expect(toasts[0]!.title).toBe("“claude.ai A” is shown again from the next session");
  });
  test("a running connector's row names the servers it was picked for: each is taken back, and the check is not read", async () => {
    const running = row("claude.ai A", { source: "claudeai", sourceLabel: "claude.ai connector", scope: null, actions: ["disable", "clear-pick"], pickedFor: ["plugin:kit:docs", "plugin:desk:api"] });
    const s = await open({ list: response([running]) });
    // A check that would name another server: it is not what decides.
    reply = (name) => (name === "getClaudeExtCensus" ? census([{ connector: "claude.ai A", server: "plugin:kit:wiki", picked: true }]) : { census: null });
    await s.press("claude-ext-servers-clear-pick");
    await until("it was told", () => toasts.length === 1);
    expect(sent.map(([n, , b]) => [n, b ?? null])).toEqual([
      ["pickConnector", { server: "plugin:kit:docs", connector: null }],
      ["pickConnector", { server: "plugin:desk:api", connector: null }],
    ]);
    expect(toasts[0]).toMatchObject({ kind: "success", title: "“claude.ai A” is shown again from the next session" });
  });
  test("the check read before a choice is taken back ends its request when the look is given up at its limit", async () => {
    const s = await open({ list: response([row("claude.ai A", { source: "claudeai", scope: null, actions: ["clear-pick"] })]) });
    const limits: (() => void)[] = [];
    __forTest.setSchedule((fn, ms) => {
      if (ms === 300_000) limits.push(fn);
      return () => {};
    });
    reply = (name) => (name === "getClaudeExtCensus" ? new Promise(() => {}) : { census: null });
    await s.press("claude-ext-servers-clear-pick");
    await until("the check is read", () => sent.some(([n]) => n === "getCensus") && limits.length > 0);
    const signal = (sent.find(([n]) => n === "getCensus")![2] as { signal?: AbortSignal } | undefined)?.signal;
    expect(signal?.aborted).toBe(false);
    for (const giveUp of limits.splice(0)) giveUp();
    expect(signal?.aborted).toBe(true);
    await until("it was told", () => toasts.length === 1);
    expect(toasts[0]).toMatchObject({ kind: "error", title: "“claude.ai A” is still hidden" });
  });
  test("a choice the check does not name is not called taken back", async () => {
    const s = await open({ list: response([row("claude.ai A", { source: "claudeai", scope: null, actions: ["clear-pick"] })]) });
    reply = (name) => (name === "getClaudeExtCensus" ? census([]) : { census: null });
    await s.press("claude-ext-servers-clear-pick");
    await until("it was told", () => toasts.length === 1);
    expect(sent.map(([n]) => n)).toEqual(["getCensus"]);
    expect(toasts[0]).toMatchObject({ kind: "info", title: "No choice to hide “claude.ai A” was found" });
  });
  test("taking it back that failed says it is still hidden", async () => {
    const s = await open({ list: response([picked()]) });
    reply = () => refusal("ext-failed", "No.");
    await s.press("claude-ext-servers-clear-pick");
    await until("it was told", () => toasts.length === 1);
    expect(toasts[0]).toMatchObject({ kind: "error", title: "“claude.ai A” is still hidden", text: "No." });
  });
  test("the duplicate check does not say none were found while Claude dropped servers it could not match", async () => {
    const s = await open({ list: response([]) });
    const unidentified = [{ plugin: "kit", server: "plugin:kit:docs" }];
    for (const [hidden, title] of [[[], "No duplicate connector could be named"], [[{}], "One duplicate connector is hidden"]] as const) {
      toasts.length = 0;
      reply = () => ({ census: { checkedAt: 1, hidden, unidentified, connectors: [] } });
      await s.press("claude-ext-servers-census-check");
      expect(toasts[0]).toMatchObject({ kind: "warning", title });
      expect(toasts[0]!.text).toContain("Claude dropped one plugin server for a connector Agetor could not name");
    }
    toasts.length = 0;
    reply = () => ({ census: { checkedAt: 1, hidden: [], unidentified: [], connectors: [] } });
    await s.press("claude-ext-servers-census-check");
    expect(toasts[0]).toMatchObject({ kind: "success", title: "No duplicate connector was found" });
  });
});

describe("rows the session does not run", () => {
  test("a stored server the session did not load says so, can be edited and removed, and the list is not called empty", async () => {
    const stored = row("later", { status: "not-loaded", toolCount: null, actions: ["edit", "remove"] });
    const s = await open({ list: response([stored]) });
    expect(textOf(s.get("claude-ext-servers-status"))).toBe("Not loaded in this session");
    expect(textOf(s.get("claude-ext-servers-not-loaded"))).toContain("It may have been added after the session started");
    expect(["edit", "remove", "reconnect", "sign-in"].map((v) => s.has(`claude-ext-servers-${v}`))).toEqual([true, true, false, false]);
    expect(s.has("claude-ext-servers-empty")).toBe(false);
    await s.unmount();
    const strict = await open({ list: response([stored], { strict: "unreadable" }) });
    expect(textOf(strict.get("claude-ext-servers-not-loaded"))).toBe("Stored, and not loaded: this session was started with no MCP servers.");
  });
  test("a backup account's own entries are their own group, marked, and edited as its own", async () => {
    const own = row("notes", { own: true, sourceLabel: "All my projects", actions: ["edit", "remove"], config: { command: "node" } });
    const s = await open({ list: response([row("notes", { actions: ["edit", "remove"] }), own], { context: context({ harnessLabel: "Backup" }) }) });
    const groups = s.all("claude-ext-servers-group").map((g) => [g.props["data-source"], s.all("claude-ext-servers-row", g).length]);
    expect(groups).toEqual([["user", 1], ["own", 1]]);
    const ownGroup = s.all("claude-ext-servers-group")[1]!;
    expect(textOf(s.get("claude-ext-servers-own-note", ownGroup))).toContain("Stored on this account only");
    expect(textOf(s.get("claude-ext-servers-own", ownGroup))).toBe("Only on Backup");
    await s.press("claude-ext-servers-edit", s.all("claude-ext-servers-row", ownGroup)[0]);
    await s.submitAround("claude-ext-servers-edit-submit");
    await until("it was sent", () => sent.length === 1);
    expect(sent[0]![0]).toBe("editServer");
    expect(sent[0]![sent[0]!.length - 1]).toMatchObject({ own: true });
  });
  test("Remove on a backup account's own entry sends own, and Remove on the first account's entry of that name does not", async () => {
    const own = row("notes", { own: true, sourceLabel: "All my projects", actions: ["edit", "remove"] });
    const s = await open({ list: response([row("notes", { actions: ["edit", "remove"] }), own], { context: context({ harnessLabel: "Backup" }) }) });
    const [first, ownGroup] = s.all("claude-ext-servers-group");
    expect(s.has("claude-ext-servers-remove", s.all("claude-ext-servers-row", ownGroup)[0])).toBe(true);
    await s.press("claude-ext-servers-remove", s.all("claude-ext-servers-row", ownGroup)[0]);
    await until("it was sent", () => sent.length === 1);
    expect(confirms.asked[0]).toMatchObject({ title: "Remove “notes”?", destructive: true });
    expect(confirms.asked[0]!.text).toContain("“All my projects” on Backup is deleted");
    expect(sent[0]).toEqual(["removeServer", TASK, "notes", "user", true]);
    await until("the row is free again", () => !s.get("claude-ext-servers-row", ownGroup).props["aria-busy"]);
    await s.press("claude-ext-servers-remove", s.all("claude-ext-servers-row", first)[0]);
    await until("it was sent", () => sent.length === 2);
    expect(sent[1]).toEqual(["removeServer", TASK, "notes", "user", false]);
  });
  test("what an edit left of an old entry is shown with its error beside the server of that name", async () => {
    const left = row("notes", { scope: null, config: null, status: "failed", actions: ["remove"], error: "An earlier edit left a copy in ~/.claude.json." });
    const s = await open({ list: response([row("notes", { actions: ["edit"] }), left]) });
    const rows = s.all("claude-ext-servers-row");
    expect(rows).toHaveLength(2);
    expect(textOf(s.get("claude-ext-servers-row-error", rows[1]))).toBe("An earlier edit left a copy in ~/.claude.json.");
    expect(s.has("claude-ext-servers-edit", rows[1])).toBe(false);
  });
  test("Remove on what an edit left drops Agetor's copy where the edit was made, a backup's own one on that account", async () => {
    const left = row("notes", { source: "project", sourceLabel: "This repository (.mcp.json)", scope: null, config: null, status: "failed", actions: ["remove"], error: "left" });
    const ownLeft = row("docs", { source: "user", sourceLabel: "All my projects", scope: null, config: null, status: "failed", actions: ["remove"], own: true, error: "left" });
    const s = await open({ list: response([left, ownLeft], { context: context({ harnessLabel: "Backup" }) }) });
    await s.press("claude-ext-servers-remove", s.row("notes"));
    await until("it was sent", () => sent.length === 1);
    expect(confirms.asked[0]).toMatchObject({ title: "Remove “notes”?", destructive: true });
    expect(confirms.asked[0]!.text).toContain("Agetor’s copy of its old entry is deleted, so it is not put back when Agetor starts again.");
    expect(sent[0]).toEqual(["removeServer", TASK, "notes", "project", false]);
    await until("the row is free again", () => !s.row("notes").props["aria-busy"]);
    await s.press("claude-ext-servers-remove", s.row("docs"));
    await until("it was sent", () => sent.length === 2);
    expect(confirms.asked[1]!.text).toContain("“All my projects” on Backup");
    expect(sent[1]).toEqual(["removeServer", TASK, "docs", "user", true]);
  });
  test("a running row with no scope is no leftover: it offers no Remove", async () => {
    const s = await open({ list: response([row("notes", { source: "project", scope: null, config: null, status: "failed", actions: [] })]) });
    expect(s.has("claude-ext-servers-remove")).toBe(false);
  });
  test("rows of one name and group are told apart: a backup's own entry and an edit's leftover each have their own key", async () => {
    const said = spyOn(console, "error").mockImplementation(() => {});
    try {
      const left = row("notes", { scope: null, config: null, status: "failed", actions: ["remove"], error: "left" });
      await open({ list: response([row("notes"), row("notes", { own: true }), left]) });
      expect(said.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("same key"))).toEqual([]);
    } finally {
      said.mockRestore();
    }
  });
  test("what several edits left of one name are rows of their own, each its own when the list is read again", async () => {
    const said = spyOn(console, "error").mockImplementation(() => {});
    try {
      const left = (file: string, over: Partial<ServerRow> = {}) =>
        row("notes", { source: "local", sourceLabel: "Only me, this repository", scope: null, config: null, status: "failed", actions: ["remove"], error: `A copy of it is in ${file}.`, ...over });
      // Edits that ran in two folders, one moved with its folder beside one made in the new one, and two project folders.
      const project = (file: string) => left(file, { source: "project", sourceLabel: "This repository (.mcp.json)" });
      const [a, b, c, d] = [left("/data/1.json"), left("/data/2.json"), project("/data/3.json"), project("/data/4.json")];
      const s = await open({ list: response([a, b, c, d]) });
      const at = (file: string) => s.all("claude-ext-servers-row").find((r) => textOf(r).includes(file))!;
      const files = ["/data/2.json", "/data/4.json"];
      const before = files.map(at);
      list = response([b, d]);
      publishClaudeExtChanged({ type: "claude_ext_changed", taskId: "t1" } as never);
      await until("the list was read again", () => s.all("claude-ext-servers-row").length === 2);
      // The same elements, so the focus in one stays there: neither took the place of the one that left.
      expect(files.map((f, i) => at(f) === before[i])).toEqual([true, true]);
      // Two that nothing tells apart still have a key each.
      list = response([b, { ...b }]);
      publishClaudeExtChanged({ type: "claude_ext_changed", taskId: "t1" } as never);
      await until("the list was read again", () => s.all("claude-ext-servers-row").every((r) => textOf(r).includes("/data/2.json")));
      expect(s.all("claude-ext-servers-row")).toHaveLength(2);
      expect(said.mock.calls.map((m) => String(m[0])).filter((m) => m.includes("same key"))).toEqual([]);
    } finally {
      said.mockRestore();
    }
  });
  test("a change the user cancelled when asked what the stack's other accounts would lose is not told as a failure", async () => {
    const s = await open({ list: response([row("notes", { actions: ["reconnect"] })]) });
    reply = () => stackReplaces();
    await s.press("claude-ext-servers-reconnect");
    await declineStackQuestion();
    await until("the row is free", () => s.get("claude-ext-servers-reconnect").props["aria-disabled"] === undefined);
    expect(toasts).toEqual([]);
  });
});

describe("waiting changes and a restart", () => {
  test("Apply now and From the next session; during a turn Apply now is off and says why", async () => {
    const s = await open({ list: response([]), overview: overview({ waitingChanges: 2 }) });
    expect(textOf(s.get("claude-ext-servers-waiting"))).toContain("2 changes wait");
    expect(textOf(s.get("claude-ext-servers-waiting"))).toContain(CONVERSATION_COST_NOTE);
    await s.press("claude-ext-servers-apply-now");
    await s.press("claude-ext-servers-apply-next");
    expect(sent).toEqual([["applyChanges", "t1", "now"], ["applyChanges", "t1", "next-session"]]);
    await s.unmount();
    const turn = await open({ list: response([], { context: context({ turnOpen: true }) }), overview: overview({ waitingChanges: 1 }) });
    expect(turn.get("claude-ext-servers-apply-now").props["aria-disabled"]).toBe(true);
    expect(turn.text()).toContain("“Apply now” is possible when this turn ends");
  });
  test("an approved server that was put off can still be applied", async () => {
    const s = await open({
      list: response([pendingRow("docs", { state: "approved", entry: undefined, connects: "apply" }, { status: "approved-waiting", actions: ["reject"] })]),
      overview: overview(),
    });
    expect(textOf(s.get("claude-ext-servers-status"))).toContain("waits for “Apply now”");
    expect(s.has("claude-ext-servers-apply-next")).toBe(false);
    await s.press("claude-ext-servers-apply-now");
    expect(sent).toEqual([["applyChanges", "t1", "now"]]);
  });
  test("a restart is offered with its reason and its sentence, asked for, and not possible in a turn", async () => {
    const s = await open({ list: response([]), overview: overview({ restart: "duplicate-found" }) });
    const notice = textOf(s.get("claude-ext-servers-restart-notice"));
    expect(notice).toContain("A plugin and a claude.ai connector offer the same server");
    expect(notice).toContain(RESTART_SESSION_NOTE);
    confirms.answer = false;
    await s.press("claude-ext-servers-restart");
    expect(sent).toEqual([]);
    await s.unmount();
    const turn = await open({ list: response([], { context: context({ turnOpen: true }) }), overview: overview({ restart: "signed-in" }) });
    expect(turn.get("claude-ext-servers-restart").props["aria-disabled"]).toBe(true);
    expect(turn.text()).toContain("You can restart when this turn ends");
  });
  test("without a live session neither is offered", async () => {
    const s = await open({ list: response([], { strict: "error", context: context({ answeredBy: "child" }) }), overview: overview({ session: "none", waitingChanges: 1, restart: "signed-in" }) });
    expect([s.has("claude-ext-servers-strict"), s.has("claude-ext-servers-waiting"), s.has("claude-ext-servers-restart")]).toEqual([true, false, false]);
  });
});

describe("what a slash command asked for", () => {
  const servers = [row("notes", { status: "disabled", actions: ["enable"] }), row("plugin:kit:docs", { source: "plugin", sourceLabel: "kit", actions: ["disable", "reconnect"] })];
  test("enable pre-fills a confirmation and does nothing before it was answered", async () => {
    confirms.answer = false;
    let done = 0;
    await open({ list: response(servers), intent: { kind: "enable", focus: "notes" }, done: () => done++ });
    await until("the confirmation", () => confirms.asked.length > 0);
    expect(confirms.asked).toEqual([{ title: "Switch on “notes”?", text: SERVER_SWITCH_NOTE, confirmLabel: "Switch on", destructive: false }]);
    expect([sent, done]).toEqual([[], 1]);
  });
  test("confirmed, it acts once, on the row the name means", async () => {
    const s = await open({ list: response(servers, { context: context({ hasConversation: true }) }), intent: { kind: "disable", focus: "Docs" } });
    await until("the change", () => sent.length > 0);
    expect(confirms.asked[0]!.title).toBe("Switch off “plugin:kit:docs”?");
    expect(confirms.asked[0]!.text).toContain(CONVERSATION_COST_NOTE);
    publishClaudeExtChanged({ type: "claude_ext_changed", harnessId: "claude-work", taskId: "t1" });
    await s.press("claude-ext-servers-add-open");
    expect(sent).toEqual([["toggleServer", "t1", "plugin:kit:docs", false]]);
    expect(confirms.asked).toHaveLength(1);
  });
  test("a name that matches nothing, and a row that cannot do it, are said and nothing is asked", async () => {
    const s = await open({ list: response(servers), intent: { kind: "reconnect", focus: "nope" } });
    expect(toasts[0]!.title).toBe("There is no server “nope” here");
    await s.render(<ServersTab scope={TASK} overview={null} intent={{ kind: "reconnect", focus: "notes" }} onIntentDone={() => {}} />);
    expect(toasts[1]).toMatchObject({ title: "“notes” cannot be reconnected", text: "Its state is: Off." });
    expect([confirms.asked, sent]).toEqual([[], []]);
  });
  test("focus only brings the row into view", async () => {
    let done = 0;
    const s = await open({ list: response(servers), intent: { kind: "focus", focus: "notes" }, done: () => done++ });
    expect(s.row("notes").props.className).toContain("border-primary");
    expect(s.row("plugin:kit:docs").props.className).not.toContain("border-primary");
    expect([done, confirms.asked, sent]).toEqual([1, [], []]);
  });
  test("findServer prefers the exact name, then one that can do it, and never guesses between two", () => {
    const rows = [row("Docs"), row("docs"), row("plugin:a:wiki"), row("plugin:b:wiki"), row("plugin:a:only"), pendingRow("two"), pendingRow("two", { folder: "/x" }, { actions: ["reconnect"] })];
    expect(findServer(rows, "docs")!.name).toBe("docs");
    expect(findServer(rows, "DOCS")!.name).toBe("Docs");
    expect(findServer(rows, "only")!.name).toBe("plugin:a:only");
    expect(findServer(rows, "wiki")).toBeNull();
    expect(findServer(rows, "two", "reconnect")!.sourceLabel).toBe("/x");
  });
});
