import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ClaudeExtApiError, api } from "../../lib/api.ts";
import { __forTest } from "../../lib/claude-ext-store.ts";
import { ApiTransitError } from "../../lib/net-retry.ts";
import { RESTART_SESSION_NOTE } from "../../lib/claude-ext-view.ts";
import type { ExtContext, ExtScope, ServerRowStatus, SignInStartResponse } from "../../../shared/claude-ext.ts";
import { confirms, context, declineStackQuestion, fakeConfirm, fakeDocument, fakeToasts, focus, mount, stackReplaces, textOf, toasts, until, type Screen } from "./servers-test-host.ts";

fakeConfirm();
const { SignInFlow, useSignIns } = await import("./SignInFlow.tsx");

const id = "claude-ext-servers-sign-in-flow";
const ADDRESS = "https://auth.example.com/authorize?state=1";
const start = (over: Partial<SignInStartResponse> = {}): SignInStartResponse => ({ authUrl: ADDRESS, callbackExpected: true, requiresUserAction: true, expiresAt: Date.now() + 600_000, ...over });

let calls: string[];
let answers: Record<string, () => unknown>;
let undo: (() => void)[];
let screen: Screen | null;
let copied: string[];

beforeEach(() => {
  __forTest.reset();
  confirms.asked.length = 0;
  confirms.answer = true;
  calls = [];
  copied = [];
  screen = null;
  answers = { startClaudeExtServerSignIn: () => start(), openExternal: () => ({ opened: true }) };
  undo = [fakeToasts(), fakeDocument()];
  for (const name of [
    "startClaudeExtServerSignIn", "submitClaudeExtServerCallback", "cancelClaudeExtServerSignIn", "reconnectClaudeExtServer", "reloadClaudeExt",
    "applyClaudeExtChanges", "restartClaudeExtSession", "openExternal", "openHarnessTerminal",
  ] as const) {
    const was = api[name];
    (api as Record<string, unknown>)[name] = async (...args: unknown[]) => {
      calls.push([name.replace("ClaudeExt", ""), ...args.map((a) => (typeof a === "string" ? a : ""))].filter(Boolean).join(" "));
      const answer = (answers[name] ?? (() => ({ ok: true, waiting: 0, held: false, errorCount: 0 })))();
      if (answer instanceof Error) throw answer;
      return answer;
    };
    undo.push(() => void ((api as Record<string, unknown>)[name] = was));
  }
  const was = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t: string) => void copied.push(t) } });
  undo.push(() => (was ? Object.defineProperty(navigator, "clipboard", was) : void delete (navigator as { clipboard?: unknown }).clipboard));
});
afterEach(async () => {
  await screen?.unmount();
  for (const u of undo.reverse()) u();
  __forTest.reset();
});

/** The tab's part: the button that begins, and the flow while one is open. */
function Host({ scope, ctx, status }: { scope: ExtScope; ctx: ExtContext; status: ServerRowStatus }) {
  const signIns = useSignIns(scope);
  const signIn = signIns.of("docs");
  return (
    <>
      <button data-testid="begin" onClick={() => void signIns.begin("docs")} />
      {signIn ? <SignInFlow scope={scope} context={ctx} signIn={signIn} status={status} onBegin={() => void signIns.begin("docs")} onClose={() => signIns.close("docs")} /> : null}
    </>
  );
}
async function begin(a: { scope?: ExtScope; ctx?: Partial<ExtContext> } = {}): Promise<{ s: Screen; status: (next: ServerRowStatus) => Promise<void> }> {
  const host = (status: ServerRowStatus) => <Host scope={a.scope ?? { task: "t1" }} ctx={context(a.ctx)} status={status} />;
  const s = (screen = await mount(host("needs-auth")));
  await s.press("begin");
  return { s, status: (next) => s.render(host(next)) };
}
const refused = (code: string, error: string) => new ClaudeExtApiError(error, 409, { error, code });

describe("signing in to a server", () => {
  test("a start that fails after the tab was left is told by a toast", async () => {
    let fail!: (e: Error) => void;
    answers.startClaudeExtServerSignIn = () => new Promise((_ok, no) => (fail = no));
    const { s } = await begin();
    await s.unmount();
    screen = null;
    fail(refused("ext-failed", "No address came."));
    await until("it was told", () => toasts.length === 1);
    expect(toasts[0]!.title).toBe("The sign-in to “docs” could not start");
  });
  test("shows the link, Copy link and the account's email, and opens nothing by itself", async () => {
    const { s } = await begin();
    expect(textOf(s.get(`${id}-account`))).toBe("For the account Work (dev@example.com).");
    expect(textOf(s.get(`${id}-link`))).toBe(ADDRESS);
    expect(calls).toEqual(["startServerSignIn docs"]);
    await s.press(`${id}-open`);
    expect(calls[1]).toBe(`openExternal ${ADDRESS}`);
    await s.press(`${id}-copy`);
    expect(copied).toEqual([ADDRESS]);
    expect(textOf(s.get(`${id}-copy`))).toBe("Copied");
  });
  for (const [what, answer] of [["was declined", () => ({ opened: false })], ["is not possible (headless)", () => new Error("not available on a headless core")]] as const) {
    test(`opening that ${what} leaves the link to use`, async () => {
      answers.openExternal = answer;
      const { s } = await begin();
      await s.press(`${id}-open`);
      expect(textOf(s.get(`${id}-not-opened`))).toContain("Open this link yourself:");
      expect(textOf(s.get(`${id}-link`))).toBe(ADDRESS);
    });
  }
  test("follows the status: it stays while the server connects and closes once it is connected", async () => {
    const { s, status } = await begin();
    expect(s.has(`${id}-finished`)).toBe(false);
    await status("pending");
    expect(s.has(id)).toBe(true);
    await status("connected");
    await until("the flow closed", () => !s.has(id));
    expect(toasts.map((t) => t.title)).toEqual(["Signed in to “docs”"]);
  });
  test("a server that is switched off meanwhile ends it without a word of success", async () => {
    const { s, status } = await begin();
    await status("disabled");
    await until("the flow closed", () => !s.has(id));
    expect(toasts).toEqual([]);
  });
  test("a browser that could not return: its address finishes the sign-in", async () => {
    const { s } = await begin();
    await s.press(`${id}-paste`);
    expect(s.get(`${id}-submit-address`).props["aria-disabled"]).toBe(true);
    await s.submitAround(`${id}-address`);
    expect(calls).toHaveLength(1);
    await s.type(`${id}-address`, " http://localhost:1/cb?code=2 ");
    answers.submitClaudeExtServerCallback = () => ({ ok: true, status: "connected" });
    const form = s.get(`${id}-paste-region`).children[0] as ReturnType<Screen["get"]>;
    (form.props.onSubmit as (e: object) => void)({ preventDefault() {} });
    await until("the flow closed", () => !s.has(id));
    expect(calls[1]).toBe("submitServerCallback docs http://localhost:1/cb?code=2");
  });
  test("Cancel lets go of it in the core too", async () => {
    const { s } = await begin();
    await s.press(`${id}-cancel`);
    expect(s.has(id)).toBe(false);
    await until("the core was told", () => calls.includes("cancelServerSignIn docs"));
  });
  test("Cancel while the address is asked for ends the sign-in that start opens, and its late answer is not shown", async () => {
    let answer!: (r: SignInStartResponse) => void;
    answers.startClaudeExtServerSignIn = () => new Promise((ok) => (answer = ok));
    const { s } = await begin();
    expect(s.text()).toContain("Asking for the sign-in address");
    await s.press(`${id}-cancel`);
    expect(s.has(id)).toBe(false);
    answer(start());
    await until("the core was told", () => calls.includes("cancelServerSignIn docs"));
    expect(calls).toEqual(["startServerSignIn docs", "cancelServerSignIn docs"]);
    await Bun.sleep(5);
    expect(s.has(id)).toBe(false);
  });
  test("a server that failed is not waited for: it says so, and Start again asks for a new link", async () => {
    const { s, status } = await begin();
    await status("failed");
    expect(textOf(s.get(`${id}-failed`))).toContain("“docs” did not connect. Start the sign-in again for a new link.");
    expect(s.text()).not.toContain("Waiting until you finish in the browser");
    await s.press(`${id}-again`);
    await until("a new start", () => calls.filter((c) => c === "startServerSignIn docs").length === 2);
  });
  test("a web address names the host it opens; one that is not is shown, and neither opened nor copied", async () => {
    const { s } = await begin();
    expect(textOf(s.get(`${id}-host`))).toBe("Opens auth.example.com");
    expect(s.has(`${id}-refused`)).toBe(false);
    await s.unmount();
    answers.startClaudeExtServerSignIn = () => start({ authUrl: "https://user:pw@auth.example.com/authorize" });
    const other = await begin();
    expect(textOf(other.s.get(`${id}-refused`))).toBe("This address has a user name or a password in it, so it is not opened from here.");
    expect([`${id}-open`, `${id}-copy`, `${id}-host`].map((t) => other.s.has(t))).toEqual([false, false, false]);
    expect(other.s.has(`${id}-cancel`)).toBe(true);
  });
  test("a label or an address of the account that would hide or reorder the text is written out", async () => {
    const { s } = await begin({ ctx: { harnessLabel: "Wo\u202erk", email: "dev\u202e@example.com" } });
    expect(textOf(s.get(`${id}-account`))).toStartWith("For the account Wo\\u202erk (dev\\u202e@example.com).");
  });
  test("a bidi or control character in the address is shown as an escape, and what is copied is the address the button opens", async () => {
    const tricky = "https://auth.example.com/authorize?state=1\u202Eexe.txt\u0007";
    answers.startClaudeExtServerSignIn = () => start({ authUrl: tricky });
    const { s } = await begin();
    expect(textOf(s.get(`${id}-link`))).toBe("https://auth.example.com/authorize?state=1\\u202eexe.txt\\u0007");
    await s.press(`${id}-copy`);
    expect(copied).toEqual([new URL(tricky).href]);
    expect(copied[0]).not.toContain("\u202e");
    await s.press(`${id}-open`);
    await until("it was opened", () => calls.some((c) => c.startsWith("openExternal")));
    expect(calls.at(-1)).toBe(`openExternal ${copied[0]}`);
  });
  test("a start the user cancelled when asked what the stack's other accounts would lose closes without a word", async () => {
    answers.startClaudeExtServerSignIn = () => stackReplaces();
    const { s } = await begin();
    await declineStackQuestion();
    await until("the flow closed", () => !s.has(id));
    expect(toasts).toEqual([]);
  });
  test("an address that ran out offers a new one, and the old one is gone", async () => {
    answers.startClaudeExtServerSignIn = () => start({ expiresAt: Date.now() - 1 });
    const { s } = await begin();
    expect([s.get(id).props["data-step"], s.has(`${id}-link`)]).toEqual(["expired", false]);
    answers.startClaudeExtServerSignIn = () => start({ authUrl: `${ADDRESS}2` });
    await s.press(`${id}-again`);
    await until("the new link", () => s.has(`${id}-link`));
    expect(textOf(s.get(`${id}-link`))).toBe(`${ADDRESS}2`);
  });
  test("already signed in: said, with nothing to open", async () => {
    answers.startClaudeExtServerSignIn = () => start({ requiresUserAction: false, authUrl: undefined });
    const { s } = await begin();
    await until("the toast", () => toasts.length > 0);
    expect([toasts[0]!.title, s.has(id)]).toEqual(["“docs” is signed in already", false]);
  });
  test("a claude without the request offers a terminal on this account; another refusal can be tried again", async () => {
    answers.startClaudeExtServerSignIn = () => refused("ext-signin-unsupported", "Only in a terminal.");
    const { s } = await begin();
    expect(textOf(s.get(`${id}-error`))).toContain("Only in a terminal.");
    expect(s.has(`${id}-again`)).toBe(false);
    await s.press(`${id}-terminal`);
    expect(calls[1]).toBe("openHarnessTerminal claude-work");
    await s.press(`${id}-cancel`);
    answers.startClaudeExtServerSignIn = () => refused("ext-server-off", "It is switched off.");
    await s.press("begin");
    expect(textOf(s.get(`${id}-error`))).toContain("It is switched off.");
    expect([s.has(`${id}-again`), s.has(`${id}-terminal`)]).toEqual([true, false]);
  });
});

describe("a claude.ai connector, whose end nobody tells", () => {
  beforeEach(() => {
    answers.startClaudeExtServerSignIn = () => start({ callbackExpected: false });
    answers.reconnectClaudeExtServer = () => ({ ok: true, status: "needs-auth" });
  });
  test("I finished reconnects; still not connected offers Reload, then Restart session", async () => {
    const { s } = await begin();
    expect(s.has(`${id}-paste`)).toBe(false);
    expect([s.has(`${id}-reload`), s.has(`${id}-restart`)]).toEqual([false, false]);
    await s.press(`${id}-finished`);
    expect(calls[1]).toBe("reconnectServer docs");
    expect(textOf(s.get(`${id}-outcome`))).toBe("“docs” is not connected yet.");
    expect([s.has(`${id}-finished`), s.has(`${id}-restart`)]).toEqual([false, false]);
    await s.press(`${id}-reload`);
    expect(calls[2]).toBe("reload");
    expect(s.text()).toContain(RESTART_SESSION_NOTE);
    await s.press(`${id}-restart`);
    expect(confirms.asked[0]!.text).toBe(RESTART_SESSION_NOTE);
    expect(calls[3]).toBe("restartSession t1");
    expect(s.has(id)).toBe(false);
  });
  test("a step that takes its button away keeps the focus in the flow, unless the user left it", async () => {
    const { s } = await begin();
    s.focus(`${id}-finished`);
    await s.press(`${id}-finished`);
    expect(focus.on === s.get(id)).toBe(true);
    s.focus("begin");
    await s.press(`${id}-reload`);
    expect(focus.on === s.get("begin")).toBe(true);
  });
  test("a button that waits for its answer keeps the focus", async () => {
    let end!: () => void;
    answers.reconnectClaudeExtServer = () => new Promise((ok) => (end = () => ok({ ok: true, status: "needs-auth" })));
    const { s } = await begin();
    await s.press(`${id}-finished`);
    expect(s.get(`${id}-finished`).props).toMatchObject({ "aria-disabled": true });
    expect(s.get(`${id}-finished`).props.disabled).toBeFalsy();
    end();
  });
  test("connected after I finished ends it, with one message", async () => {
    answers.reconnectClaudeExtServer = () => ({ ok: true, status: "connected" });
    const { s, status } = await begin();
    await s.press(`${id}-finished`);
    expect(s.has(id)).toBe(false);
    await status("connected");
    expect(toasts.map((t) => t.title)).toEqual(["Signed in to “docs”"]);
  });
  test("a reload that would cost the conversation says so and applies only when asked", async () => {
    answers.reloadClaudeExt = () => refused("ext-held", "Reloading now would change this conversation's tools.");
    const { s } = await begin();
    await s.press(`${id}-finished`);
    await s.press(`${id}-reload`);
    expect(textOf(s.get(`${id}-error`))).toContain("Reloading now would change");
    expect(calls).toHaveLength(3);
    await s.press(`${id}-apply`);
    expect(calls[3]).toBe("applyChanges t1 now");
    expect(s.has(`${id}-restart`)).toBe(true);
  });
  describe("a step that ends after the tab was left", () => {
    /** Presses, leaves while the request is open, and lets it end. */
    const leaveDuring = async (s: Screen, api: string, press: () => Promise<void>, ends: unknown) => {
      let end!: () => void;
      answers[api] = () => new Promise((ok, no) => (end = () => (ends instanceof Error ? no(ends) : ok(ends))));
      await press();
      await s.unmount();
      expect(toasts.map((t) => t.kind)).not.toContain("error");
      end();
    };
    const lost = refused("ext-claude-failed", "Claude did not answer.");
    const failed = (title: string) => ({ kind: "error" as const, title, text: "Claude did not answer.", stays: true });
    test("I finished", async () => {
      const { s } = await begin();
      await leaveDuring(s, "reconnectClaudeExtServer", () => s.press(`${id}-finished`), lost);
      await until("it was told", () => toasts.length === 1);
      expect(toasts[0]).toEqual(failed("The server was not reconnected"));
    });
    test("I finished, and it is still not connected", async () => {
      const { s } = await begin();
      await leaveDuring(s, "reconnectClaudeExtServer", () => s.press(`${id}-finished`), { ok: true, status: "needs-auth" });
      await until("it was told", () => toasts.length === 1);
      expect(toasts[0]).toMatchObject({ kind: "info", title: "“docs” is not connected yet." });
    });
    test("Reload", async () => {
      const { s } = await begin();
      await s.press(`${id}-finished`);
      await leaveDuring(s, "reloadClaudeExt", () => s.press(`${id}-reload`), lost);
      await until("it was told", () => toasts.length === 1);
      expect(toasts[0]).toEqual(failed("Nothing was reloaded"));
    });
    test("Restart session", async () => {
      const { s } = await begin();
      await s.press(`${id}-finished`);
      await s.press(`${id}-reload`);
      await leaveDuring(s, "restartClaudeExtSession", () => s.press(`${id}-restart`), lost);
      await until("it was told", () => toasts.length === 1);
      expect(toasts[0]).toEqual(failed("The session was not restarted"));
    });
    test("Finish with this address", async () => {
      answers.startClaudeExtServerSignIn = () => start();
      const { s } = await begin();
      await s.press(`${id}-paste`);
      await s.type(`${id}-address`, "http://localhost:1234/callback?code=c");
      const form = () => s.submitAround(`${id}-address`);
      await leaveDuring(s, "submitClaudeExtServerCallback", form, lost);
      await until("it was told", () => toasts.length === 1);
      expect(toasts[0]).toEqual(failed("The address was not accepted"));
    });
    test("nothing more is said once the server is connected", async () => {
      const { s, status } = await begin();
      let end!: () => void;
      answers.reconnectClaudeExtServer = () => new Promise((_ok, no) => (end = () => no(lost)));
      await s.press(`${id}-finished`);
      await status("connected");
      end();
      await new Promise((r) => setTimeout(r, 20));
      expect(toasts.map((t) => t.title)).toEqual(["Signed in to “docs”"]);
    });
  });
  describe("a step whose answer was lost names what it was about", () => {
    const lost = () => new ApiTransitError("request to http://127.0.0.1:1/x failed");
    test("each step of a connector, in the flow", async () => {
      const { s } = await begin();
      answers.reconnectClaudeExtServer = lost;
      await s.press(`${id}-finished`);
      expect(textOf(s.get(`${id}-error`))).toStartWith("“docs” may or may not have been reconnected.");
      answers.reconnectClaudeExtServer = () => ({ ok: true, status: "needs-auth" });
      await s.press(`${id}-finished`);
      answers.reloadClaudeExt = () => refused("ext-held", "Reloading now would change this conversation's tools.");
      await s.press(`${id}-reload`);
      answers.applyClaudeExtChanges = lost;
      await s.press(`${id}-apply`);
      expect(textOf(s.get(`${id}-error`))).toStartWith("The waiting changes may or may not have been applied in this session.");
      answers.reloadClaudeExt = lost;
      await s.press(`${id}-reload`);
      expect(textOf(s.get(`${id}-error`))).toStartWith("Plugins, skills and MCP servers may or may not have been reloaded.");
      answers.reloadClaudeExt = () => ({ ok: true, waiting: 0, held: false, errorCount: 0 });
      await s.press(`${id}-reload`);
      answers.restartClaudeExtSession = lost;
      await s.press(`${id}-restart`);
      expect(textOf(s.get(`${id}-error`))).toStartWith("The session may or may not have been restarted.");
    });
    test("the address a browser ended on", async () => {
      answers.startClaudeExtServerSignIn = () => start();
      const { s } = await begin();
      answers.submitClaudeExtServerCallback = lost;
      await s.press(`${id}-paste`);
      await s.type(`${id}-address`, "http://localhost:1234/callback?code=c");
      await s.submitAround(`${id}-address`);
      expect(textOf(s.get(`${id}-error`))).toStartWith("The address for “docs” may or may not have been accepted.");
    });
    test("the start, in the flow and once the tab was left, and the terminal", async () => {
      answers.startClaudeExtServerSignIn = lost;
      const { s } = await begin();
      expect(textOf(s.get(`${id}-error`))).toStartWith("The sign-in to “docs” may or may not have been started.");
      let fail!: (e: Error) => void;
      answers.startClaudeExtServerSignIn = () => new Promise((_ok, no) => (fail = no));
      await s.press(`${id}-again`);
      await s.unmount();
      screen = null;
      fail(lost());
      await until("it was told", () => toasts.length === 1);
      expect(toasts[0]!.title).toBe("The sign-in to “docs” may or may not have been started.");
      answers.startClaudeExtServerSignIn = () => refused("ext-signin-unsupported", "Only in a terminal.");
      answers.openHarnessTerminal = lost;
      const again = await begin();
      await again.s.press(`${id}-terminal`);
      await until("it was told", () => toasts.length === 2);
      expect(toasts[1]!.title).toBe("The terminal may or may not have been opened.");
    });
    test("a step that ends after the tab was left", async () => {
      let end!: () => void;
      answers.reconnectClaudeExtServer = () => new Promise((_ok, no) => (end = () => no(lost())));
      const { s } = await begin();
      await s.press(`${id}-finished`);
      await s.unmount();
      screen = null;
      end();
      await until("it was told", () => toasts.length === 1);
      expect(toasts[0]).toMatchObject({ kind: "error", title: "“docs” may or may not have been reconnected.", stays: true });
    });
  });
  test("during a turn Reload is off and says why", async () => {
    const { s } = await begin({ ctx: { turnOpen: true } });
    await s.press(`${id}-finished`);
    expect(s.get(`${id}-reload`).props["aria-disabled"]).toBe(true);
    await s.press(`${id}-reload`);
    expect(calls).toHaveLength(2);
    expect(s.text()).toContain("You can reload when this turn ends.");
  });
  test("an account has no session to restart", async () => {
    const { s } = await begin({ scope: { harness: "claude-work" }, ctx: { taskId: null, answeredBy: "child" } });
    await s.press(`${id}-finished`);
    await s.press(`${id}-reload`);
    expect(s.has(`${id}-restart`)).toBe(false);
    expect(s.text()).toContain("in the account’s next session");
  });
});
