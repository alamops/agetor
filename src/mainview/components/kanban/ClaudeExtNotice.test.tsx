// The notice of a Claude task's MCP servers (docs/plans/claude-mcp-plugins-parity.md §7.5): what it says for each state, and
// what its buttons do. It is mounted in the same bare host as the Servers tab's test, because `bun test` has no DOM.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ClaudeExtApiError, api } from "../../lib/api.ts";
import { __forTest } from "../../lib/claude-ext-store.ts";
import { ApiTransitError } from "../../lib/net-retry.ts";
import { CONVERSATION_COST_NOTE, RESTART_SESSION_NOTE } from "../../lib/claude-ext-view.ts";
import type { ManagerSlashTarget, Overview, ParkedAsk, PendingServer } from "../../../shared/claude-ext.ts";
import { confirms, declineStackQuestion, fakeConfirm, fakeDocument, fakeToasts, mount, overview, stackReplaces, textOf, toasts, until, type Screen } from "../claude-ext/servers-test-host.ts";

fakeConfirm();
const { ClaudeExtNotice, askContent, askFields, hasClaudeExtNotice } = await import("./ClaudeExtNotice.tsx");

const pending = (name: string, over: Partial<PendingServer> = {}): PendingServer => ({
  name, folder: "/repos/shop", entry: { command: "node" }, fingerprint: `fp-${name}`, state: "new", liveConnect: true, ...over,
});
const link: ParkedAsk = { id: "a1", server: "docs", url: "https://auth.example.com/go?x=1", message: "Please sign in" };

let sent: [string, ...unknown[]][];
let reply: (name: string) => unknown;
let screen: Screen | null;
let restore: (() => void)[];
let opened: Partial<ManagerSlashTarget>[];

beforeEach(() => {
  __forTest.reset();
  confirms.asked.length = 0;
  confirms.answer = true;
  sent = [];
  opened = [];
  reply = () => ({ ok: true });
  screen = null;
  restore = [fakeToasts(), fakeDocument()];
  for (const name of ["answerClaudeExtAsk", "applyClaudeExtChanges", "restartClaudeExtSession", "reconnectClaudeExtServer", "openExternal"] as const) {
    const was = api[name];
    (api as Record<string, unknown>)[name] = async (...args: unknown[]) => {
      sent.push([name, ...args]);
      const answer = reply(name);
      if (answer instanceof Error) throw answer;
      return answer;
    };
    restore.push(() => void ((api as Record<string, unknown>)[name] = was));
  }
});
afterEach(async () => {
  await screen?.unmount();
  for (const undo of restore.reverse()) undo();
  __forTest.reset();
});

async function show(over: Partial<Overview> | null, turnOpen = false): Promise<Screen> {
  screen = await mount(<ClaudeExtNotice taskId="t1" overview={over === null ? null : overview(over)} turnOpen={turnOpen} onOpenManager={(to) => void opened.push(to)} />);
  return screen;
}

describe("when there is something to say", () => {
  test("nothing read, nothing wrong and servers that are just not connected say nothing", async () => {
    expect(hasClaudeExtNotice(null)).toBe(false);
    expect(hasClaudeExtNotice(overview({ quiet: 4 }))).toBe(false);
    expect(hasClaudeExtNotice(overview({ supported: false }))).toBe(false);
    expect((await show({ quiet: 4 })).has("claude-ext-notice")).toBe(false);
  });

  test("each kind of thing that waits is enough on its own", () => {
    for (const over of [
      { pending: [pending("a")] },
      { attention: [{ name: "a", status: "failed" as const }] },
      { asks: [link] },
      { waitingChanges: 1 },
      { violations: ["a"] },
      { strict: "unreadable" as const },
      { restart: "load-approved" as const },
    ]) expect(hasClaudeExtNotice(overview(over))).toBe(true);
  });

  test("a restart is not offered for a session that is gone", () => {
    expect(hasClaudeExtNotice(overview({ restart: "load-approved", session: "none" }))).toBe(false);
  });
});

describe("project servers", () => {
  test("names the ones that wait, new and changed apart, and Review opens the manager at the first", async () => {
    const s = await show({ pending: [pending("alpha"), pending("beta", { state: "changed" })] });
    const text = textOf(s.get("claude-ext-notice-pending"));
    expect(text).toContain("This repository adds an MCP server that needs your approval: “alpha”.");
    expect(text).toContain("“beta” changed in the repository after you decided about it");
    await s.press("claude-ext-notice-review");
    expect(opened).toEqual([{ tab: "servers", focus: "alpha" }]);
    // Nothing is approved from here: the entry is read in the manager first.
    expect(sent).toEqual([]);
  });

  test("a name a file wrote cannot hide or reorder the sentence", async () => {
    const s = await show({ pending: [pending("ok\u202Eevil")] });
    expect(s.text()).not.toContain("\u202E");
  });
});

describe("servers that worked before", () => {
  test("one that stopped is reconnected, and how that ended is told", async () => {
    reply = () => ({ ok: true, status: "failed", error: "spawn ENOENT" });
    const s = await show({ attention: [{ name: "db", status: "failed" }] });
    expect(s.text()).toContain("The MCP server “db” stopped working.");
    await s.press("claude-ext-notice-reconnect");
    await until("the toast", () => toasts.length > 0);
    expect(sent).toEqual([["reconnectClaudeExtServer", { task: "t1" }, "db"]]);
    expect(toasts[0]).toMatchObject({ kind: "error", title: "“db” did not connect", text: "spawn ENOENT" });
  });

  test("one that needs a sign-in goes to the manager, and offers no reconnect", async () => {
    const s = await show({ attention: [{ name: "crm", status: "needs-auth" }] });
    expect(s.text()).toContain("The MCP server “crm” needs a sign-in.");
    expect(s.has("claude-ext-notice-reconnect")).toBe(false);
    await s.press("claude-ext-notice-open");
    expect(opened).toEqual([{ tab: "servers", focus: "crm" }]);
  });

  test("with no session there is nothing to reconnect", async () => {
    const s = await show({ session: "none", attention: [{ name: "db", status: "failed" }] });
    expect(s.has("claude-ext-notice-reconnect")).toBe(false);
    expect(s.has("claude-ext-notice-open")).toBe(true);
  });
});

describe("requests of servers", () => {
  test("a link is shown whole, opened and answered; it cannot be answered twice", async () => {
    reply = (name) => (name === "openExternal" ? { opened: true } : { ok: true });
    const s = await show({ asks: [link] });
    expect(s.text()).toContain("The MCP server “docs” asks you to open a link.");
    expect(s.text()).toContain("Please sign in");
    expect(s.text()).toContain(link.url!);
    await s.press("claude-link-open");
    await s.press("claude-ext-notice-ask-accept");
    await until("the answer", () => sent.length === 2);
    await until("its buttons are off", () => s.get("claude-ext-notice-ask-accept").props["aria-disabled"] === true);
    expect(textOf(s.get("claude-ext-notice-ask-accept"))).toBe("Sent");
    await s.press("claude-ext-notice-ask-accept");
    expect(sent).toEqual([["openExternal", link.url], ["answerClaudeExtAsk", "t1", "a1", { action: "accept" }]]);
  });

  test("a browser that did not open says so", async () => {
    reply = () => ({ opened: false });
    const s = await show({ asks: [link] });
    await s.press("claude-link-open");
    await until("the hint", () => s.text().includes("The browser did not open."));
  });

  test("an address that is no web page is shown with the reason, and neither opened nor copied", async () => {
    const s = await show({ asks: [{ ...link, url: "file:///etc/hosts" }] });
    expect(s.text()).toContain("file:///etc/hosts");
    expect(textOf(s.get("claude-link-refused"))).toBe("Only a web address (http or https) is opened from here.");
    expect(s.has("claude-link-open")).toBe(false);
    expect(s.has("claude-link-copy")).toBe(false);
  });

  test("a web address names the host it opens; one with a password in it is refused", async () => {
    const s = await show({ asks: [link, { ...link, id: "a2", url: "https://me:secret@auth.example.com/go" }] });
    expect(s.all("claude-link-host").map(textOf)).toEqual(["Opens auth.example.com"]);
    expect(s.all("claude-link-open")).toHaveLength(1);
    expect(s.all("claude-link-copy")).toHaveLength(1);
    expect(textOf(s.get("claude-link-refused"))).toBe("This address has a user name or a password in it, so it is not opened from here.");
  });

  test("an answer the user cancelled when asked what the stack's other accounts would lose is not told as a failure", async () => {
    reply = () => stackReplaces();
    const s = await show({ asks: [link] });
    await s.press("claude-ext-notice-ask-decline");
    await declineStackQuestion();
    await until("the action ended", () => s.get("claude-ext-notice-ask-decline").props["aria-disabled"] === undefined);
    expect(sent).toHaveLength(1);
    expect(toasts).toEqual([]);
  });

  test("two presses before the first is seen send one answer, and one that failed leaves the next press free", async () => {
    const s = await show({ asks: [link] });
    // The buttons as drawn before either press: nothing has been drawn again between the two.
    const accept = s.get("claude-ext-notice-ask-accept").props.onClick as (e: object) => void;
    const decline = s.get("claude-ext-notice-ask-decline").props.onClick as (e: object) => void;
    const e = { preventDefault() {}, stopPropagation() {} };
    const answers = () => sent.filter(([name]) => name === "answerClaudeExtAsk").map(([, , , body]) => body);
    reply = () => new Error("it broke");
    accept(e);
    decline(e);
    await until("the failure is told", () => toasts.length > 0);
    expect(answers()).toEqual([{ action: "accept" }]);
    expect(toasts.map((t) => t.title)).toEqual(["The answer was not sent"]);
    reply = () => ({ ok: true });
    await s.press("claude-ext-notice-ask-decline");
    await until("it is declined", () => s.text().includes("Declined"));
    expect(answers()).toEqual([{ action: "accept" }, { action: "decline" }]);
  });

  test("Decline declines, and a refused answer is told and can be tried again", async () => {
    reply = () => new ClaudeExtApiError("This request is not waiting any more.", 404, { error: "This request is not waiting any more.", code: "not-found" });
    const s = await show({ asks: [link] });
    await s.press("claude-ext-notice-ask-decline");
    await until("the toast", () => toasts.length > 0);
    expect(sent).toEqual([["answerClaudeExtAsk", "t1", "a1", { action: "decline" }]]);
    expect(toasts[0]).toMatchObject({ kind: "error", title: "The answer was not sent" });
    expect(s.get("claude-ext-notice-ask-decline").props["aria-disabled"]).toBeUndefined();
  });

  test("a declined request says so until it is gone", async () => {
    const s = await show({ asks: [{ id: "f1", server: "crm", message: "Who?", requestedSchema: { properties: { who: { type: "string" } } } }] });
    await s.press("claude-ext-notice-ask-decline");
    await until("the answer", () => textOf(s.get("claude-ext-notice-ask-decline")) === "Declined");
    expect(textOf(s.get("claude-ext-notice-ask-send"))).toBe("Send");
  });

  test("a form is checked, then sent with its fields' types", async () => {
    const s = await show({
      asks: [{ id: "f1", server: "crm", message: "Who?", requestedSchema: { type: "object", required: ["count"], properties: { count: { type: "integer", title: "How many" } } } }],
    });
    expect(s.text()).toContain("The MCP server “crm” asks for input.");
    await s.submitAround("claude-ext-notice-ask-send");
    expect(s.text()).toContain("This is required.");
    expect(sent).toEqual([]);
    const input = (n: ReturnType<Screen["get"]>): ReturnType<Screen["get"]> | null =>
      n.type === "input" ? n : n.children.reduce<ReturnType<Screen["get"]> | null>((found, c) => found ?? ("type" in c ? input(c) : null), null);
    (input(s.get("claude-ext-notice-ask"))!.props.onChange as (e: object) => void)({ target: { value: "3" } });
    await until("the typed value", () => input(s.get("claude-ext-notice-ask"))!.props.value === "3");
    await s.submitAround("claude-ext-notice-ask-send");
    await until("the answer", () => sent.length > 0);
    expect(sent).toEqual([["answerClaudeExtAsk", "t1", "f1", { action: "accept", content: { count: 3 } }]]);
    await until("it says so", () => textOf(s.get("claude-ext-notice-ask-send")) === "Sent");
  });
});

describe("a form's fields", () => {
  const schema = {
    type: "object",
    required: ["name", "size"],
    properties: {
      name: { type: "string", title: "Name", description: "Yours" },
      size: { enum: ["s", "l"], enumNames: ["Small", "Large"] },
      ok: { type: "boolean", default: false },
      tags: { type: "array", items: { enum: [1, 2, 3] }, default: [2] },
      words: { type: "array", items: { type: "string" } },
      ratio: { type: "number" },
    },
  };

  test("every kind of field keeps its value's type", () => {
    const fields = askFields(schema);
    expect(fields.map((f) => [f.name, f.type, f.required, f.initial])).toEqual([
      ["name", "text", true, ""], ["size", "choice", true, ""], ["ok", "boolean", false, "1"], ["tags", "choices", false, [1]], ["words", "list", false, ""], ["ratio", "number", false, ""],
    ]);
    expect(askContent(fields, { name: " Ada ", size: "1", tags: [0, 2], words: "a, b,", ratio: "0.5" })).toEqual({
      content: { name: "Ada", size: "l", ok: false, tags: [1, 3], words: ["a", "b"], ratio: 0.5 },
    });
  });

  test("titled choices are offered by title and answered by their constant", () => {
    const fields = askFields({
      properties: {
        plan: { type: "string", oneOf: [{ const: "p1", title: "Free" }, { const: "p2", title: "Team" }], default: "p2" },
        areas: { type: "array", items: { anyOf: [{ const: 1, title: "Sales" }, { const: 2, title: "Support" }] } },
      },
    });
    expect(fields.map((f) => [f.type, f.options.map((o) => o.label), f.initial])).toEqual([["choice", ["Free", "Team"], "1"], ["choices", ["Sales", "Support"], []]]);
    expect(askContent(fields, { areas: [1] })).toEqual({ content: { plan: "p2", areas: [2] } });
  });

  test("optional fields left empty are left out; what is missing or no number is named", () => {
    const fields = askFields(schema);
    expect(askContent(fields, { name: "Ada", size: "0", tags: [] })).toEqual({ content: { name: "Ada", size: "s", ok: false } });
    expect(askContent(fields, { ratio: "much" })).toEqual({ errors: { name: "This is required.", size: "This is required.", ratio: "This is not a number." } });
    expect(askContent(askFields({ properties: { n: { type: "integer" } } }), { n: "1.5" })).toEqual({ errors: { n: "This is not a whole number." } });
  });

  test("a schema that is no object has no field", () => {
    expect(askFields(undefined)).toEqual([]);
    expect(askFields("x")).toEqual([]);
  });

  test("a field named like a JavaScript object's own part stays a field", () => {
    const made = askContent(askFields(JSON.parse('{"properties":{"constructor":{"type":"string"}}}')), {});
    expect(made).toEqual({ content: {} });
  });
});

describe("changes that wait", () => {
  test("both ways are offered with the cost, and each sends its mode", async () => {
    reply = () => ({ ok: true, waiting: 0, held: false });
    const s = await show({ waitingChanges: 2 });
    expect(s.text()).toContain("2 changes of the extensions wait for this conversation.");
    expect(s.text()).toContain(CONVERSATION_COST_NOTE);
    await s.press("claude-ext-notice-apply-now");
    await until("the first toast", () => toasts.length === 1);
    await s.press("claude-ext-notice-apply-next");
    await until("the second toast", () => toasts.length === 2);
    expect(sent).toEqual([["applyClaudeExtChanges", "t1", "now"], ["applyClaudeExtChanges", "t1", "next-session"]]);
  });

  test("nothing is applied into a turn that is open", async () => {
    const s = await show({ waitingChanges: 1 }, true);
    await s.press("claude-ext-notice-apply-now");
    expect(sent).toEqual([]);
    expect(s.get("claude-ext-notice-apply-next").props["aria-disabled"]).toBeUndefined();
  });
});

describe("an action whose answer was lost", () => {
  test("names what it was about, for each of the notice's actions", async () => {
    reply = () => new ApiTransitError("request to http://127.0.0.1:1/x failed");
    const s = await show({ attention: [{ name: "db", status: "failed" }], asks: [link], waitingChanges: 1, restart: "load-approved" });
    for (const press of ["claude-ext-notice-reconnect", "claude-ext-notice-ask-decline", "claude-ext-notice-apply-now", "claude-ext-notice-apply-next", "claude-ext-notice-restart-button"]) {
      const before = toasts.length;
      await s.press(press);
      await until(`the toast of ${press}`, () => toasts.length === before + 1);
    }
    expect(toasts.map((t) => [t.kind, t.title, t.stays])).toEqual([
      ["error", "“db” may or may not have been reconnected.", true],
      ["error", "The answer to “docs” may or may not have been sent.", true],
      ["error", "The waiting changes may or may not have been applied in this session.", true],
      ["error", "The waiting changes may or may not have been left to the next session.", true],
      ["error", "The session may or may not have been restarted.", true],
    ]);
  });
});

describe("restart", () => {
  test("says what a restart ends, asks, and then restarts", async () => {
    const s = await show({ restart: "load-approved" });
    expect(s.get("claude-ext-notice-restart").props["data-tone"]).toBe("info");
    expect(s.text()).toContain("This ends the running Claude process and its background commands. The conversation continues with your next message.");
    confirms.answer = false;
    await s.press("claude-ext-notice-restart-button");
    expect(sent).toEqual([]);
    confirms.answer = true;
    await s.press("claude-ext-notice-restart-button");
    await until("the toast", () => toasts.length > 0);
    expect(confirms.asked[1]).toMatchObject({ title: "Restart this session?", text: RESTART_SESSION_NOTE, confirmLabel: "Restart session" });
    expect(sent).toEqual([["restartClaudeExtSession", "t1"]]);
  });

  test("it waits for the turn to end", async () => {
    const s = await show({ restart: "stale-server" }, true);
    await s.press("claude-ext-notice-restart-button");
    expect(confirms.asked).toEqual([]);
    expect(s.text()).toContain("you can restart when this turn ends");
  });

  test("a session started without its servers, and one started in spite of the hold, are dangers with their reason", async () => {
    const s = await show({ strict: "unreadable", violations: ["sneaky"] });
    const notice = s.get("claude-ext-notice-restart");
    expect(notice.props["data-tone"]).toBe("danger");
    expect(textOf(notice)).toContain("A .mcp.json file of this task could not be read");
    expect(textOf(notice)).toContain("Claude started “sneaky” although Agetor held it back.");
    expect(s.has("claude-ext-notice-restart-button")).toBe(true);
    await s.press("claude-ext-notice-violation-review");
    expect(opened).toEqual([{ tab: "servers", focus: "sneaky" }]);
  });

  test("with no session the reason stays and there is nothing to restart", async () => {
    const s = await show({ strict: "claude-too-old", session: "none" });
    expect(s.get("claude-ext-notice-restart").props["data-reason"]).toBe("claude-too-old");
    expect(s.has("claude-ext-notice-restart-button")).toBe(false);
    expect(s.text()).not.toContain(RESTART_SESSION_NOTE);
  });
});
