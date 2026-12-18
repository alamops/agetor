/** The stack's accounts: what is said before and after a check, the check itself, and the list. Hooks run on ink's renderer (no DOM). */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Text } from "ink";
import { render } from "ink-testing-library";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AccountResponse, AccountStackMember, ExtScope, ServerRow, ServersResponse } from "../../../shared/claude-ext.ts";
import { __forTest } from "../../lib/claude-ext-store.ts";
import { accountSummary, checkMember, hasStackStrip, memberLines, StackStrip, useMemberChecks, type StackStripApi } from "./StackStrip.tsx";

const member = (over: Partial<AccountStackMember> = {}): AccountStackMember => ({ harnessId: "h1", label: "First", isWriteAccount: false, neverConnected: [], ...over });
const server = (name: string, status: ServerRow["status"]) => ({ name, status });

beforeEach(() => __forTest.reset());
afterEach(() => __forTest.reset());

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(done()).toBe(true);
}

describe("accountSummary", () => {
  test("says how the account is signed in, and that nothing or only “none” is not signed in", () => {
    expect(accountSummary({ email: "someone@example.invalid", organization: "Org", subscriptionType: "max", apiProvider: "firstParty" }))
      .toEqual({ signedIn: true, text: "Signed in as someone@example.invalid", plan: "Org · max" });
    expect(accountSummary({ apiKeySource: "user", tokenSource: "none" })).toMatchObject({ signedIn: true, text: "Uses an API key (user)" });
    expect(accountSummary({ apiProvider: "bedrock" })).toMatchObject({ signedIn: true, text: "Uses another API provider (bedrock)" });
    expect(accountSummary({ tokenSource: "file" })).toMatchObject({ signedIn: true, text: "Signed in" });
    expect(accountSummary({ email: "a\u202eb@example.invalid", organization: "Or\u202eg" })).toMatchObject({ text: "Signed in as a\\u202eb@example.invalid", plan: "Or\\u202eg" });
    for (const out of [null, {}, { apiProvider: "firstParty" }, { tokenSource: "none", apiKeySource: "none", apiProvider: "firstParty" }]) {
      expect(accountSummary(out)).toEqual({ signedIn: false, text: "Not signed in to Claude", plan: "" });
    }
  });
});

describe("memberLines", () => {
  test("before a check it says what is likely, never that all is well", () => {
    expect(memberLines(member({ neverConnected: ["docs"] }), null)).toEqual([{ tone: "warning", text: "Likely needs a sign-in", names: ["docs"] }]);
    expect(memberLines(member(), null)).toEqual([{ tone: "muted", text: "No missing sign-in is known", names: [] }]);
  });
  test("after a check the answer wins over the guess, and a server it did not list keeps the guess", () => {
    const lines = memberLines(member({ neverConnected: ["docs", "issues", "repo-only"] }), {
      signedIn: true,
      servers: [server("docs", "needs-auth"), server("issues", "connected"), server("build", "failed"), server("slow", "pending"), server("off", "disabled")],
    });
    expect(lines.map((l) => [l.tone, l.names])).toEqual([["warning", ["docs"]], ["danger", ["build"]], ["muted", ["slow"]], ["warning", ["repo-only"]]]);
    expect(lines[0]!.text).toBe("Needs a sign-in");
  });
  test("a server the check lists but did not load keeps the guess that it needs a sign-in", () => {
    const lines = memberLines(member({ neverConnected: ["docs"] }), { signedIn: true, servers: [server("docs", "not-loaded")] });
    expect(lines.map((l) => [l.text, l.names])).toEqual([["Connected on another account and never here", ["docs"]]]);
  });
  test("an account that is signed out says so first, also when its servers connect", () => {
    expect(memberLines(member(), { signedIn: false, servers: [server("docs", "connected")] })).toEqual([{ tone: "warning", text: "Not signed in to Claude", names: [] }]);
  });
  test("nothing missing is a success only when something connected", () => {
    expect(memberLines(member(), { signedIn: true, servers: [server("docs", "connected")] })[0]).toMatchObject({ tone: "success", text: "No sign-in is missing" });
    expect(memberLines(member(), { signedIn: true, servers: [] })[0]).toMatchObject({ tone: "muted" });
  });
});

describe("Check", () => {
  function fakeApi(fails = { now: false }, gate: Promise<void> = Promise.resolve()) {
    const asked: [string, ExtScope][] = [];
    const api: StackStripApi = {
      getClaudeExtAccount: async (scope) => {
        asked.push(["account", scope]);
        await gate;
        return { account: { email: "someone@example.invalid" } } as AccountResponse;
      },
      listClaudeExtServers: async (scope) => {
        asked.push(["servers", scope]);
        if (fails.now) throw new Error("no answer");
        return { servers: [{ ...server("docs", "needs-auth"), source: "user" }] } as ServersResponse;
      },
    };
    return { api, asked };
  }

  test("asks that account itself, not the tab's scope", async () => {
    const { api, asked } = fakeApi();
    expect(await checkMember("h2", api)).toEqual({ signedIn: true, servers: [server("docs", "needs-auth")] });
    expect(asked).toEqual([["account", { harness: "h2" }], ["servers", { harness: "h2" }]]);
  });

  test("a check given up at its limit ends the request it is waiting for", async () => {
    const limits: (() => void)[] = [];
    __forTest.setSchedule((fn, ms) => {
      if (ms === 300_000) limits.push(fn);
      return () => {};
    });
    const signals: (AbortSignal | undefined)[] = [];
    const api: StackStripApi = {
      getClaudeExtAccount: async (_scope, opts) => {
        signals.push(opts?.signal);
        return await new Promise<never>(() => {});
      },
      listClaudeExtServers: async () => ({ servers: [] }) as unknown as ServersResponse,
    };
    let checks!: ReturnType<typeof useMemberChecks>;
    const Probe = () => {
      checks = useMemberChecks(() => {}, api);
      return createElement(Text, null, "x");
    };
    const app = render(createElement(Probe));
    void checks.check("h2");
    await until(() => signals.length === 1 && limits.length === 1);
    expect(signals[0]?.aborted).toBe(false);
    limits[0]!();
    expect(signals[0]?.aborted).toBe(true);
    await until(() => checks.errorOf("h2") !== null);
    app.unmount();
  });

  test("the result is kept per account, the account is read again, and a later failure keeps the result beside its error", async () => {
    const fails = { now: false };
    let open!: () => void;
    const { api } = fakeApi(fails, new Promise((resolve) => (open = resolve)));
    let checked = 0;
    let checks!: ReturnType<typeof useMemberChecks>;
    const Probe = () => {
      checks = useMemberChecks(() => checked++, api);
      return createElement(Text, null, "x");
    };
    const app = render(createElement(Probe));
    const first = checks.check("h2");
    await until(() => checks.isChecking("h2"));
    expect(checks.isChecking("h1")).toBe(false);
    open();
    await first;
    await until(() => checks.checkOf("h2") !== null && !checks.isChecking("h2"));
    expect(checked).toBe(1);
    expect(checks.checkOf("h1")).toBeNull();
    fails.now = true;
    await checks.check("h2");
    await until(() => checks.errorOf("h2") !== null);
    expect(checks.errorOf("h2")).toEqual({ title: "The account was not checked", message: "no answer" });
    expect(checks.checkOf("h2")?.servers).toEqual([server("docs", "needs-auth")]);
    expect(checked).toBe(1);
    app.unmount();
  });
});

describe("StackStrip", () => {
  const accounts = [member({ isWriteAccount: true }), member({ harnessId: "h2", label: "Second", neverConnected: ["docs", "a\u202eb"] })];
  const html = (list = accounts) => renderToStaticMarkup(<StackStrip accounts={list} currentHarnessId="h2" onChecked={() => {}} />);

  test("lists each account, which one it is, what is missing, and a named Check", () => {
    const markup = html();
    const [first, second] = [...markup.matchAll(/<li.*?<\/li>/g)].map((m) => m[0]);
    expect(first).toContain("Changes are made here");
    expect(first).not.toContain("This account");
    expect(first).toContain('aria-label="Check First"');
    expect(second).toContain("This account");
    expect(second).toContain("Likely needs a sign-in");
    expect(second).toContain('title="docs"');
    expect(second).not.toContain("\u202e");
    expect(second).toContain('data-testid="claude-ext-account-check-h2"');
  });
  test("a 200-character name is cut and kept whole in its title", () => {
    const long = "n".repeat(200);
    const markup = html([member({ label: long, neverConnected: [long] }), member({ harnessId: "h2" })]);
    expect(markup.match(new RegExp(`<span[^>]*(?:truncate[^>]*title="${long}"|title="${long}"[^>]*truncate)`, "g"))).toHaveLength(2);
  });
  test("a check under way disables only its own button", () => {
    __forTest.seed({ busy: new Map([["harness:h2 account-check", 1]]) });
    const markup = html();
    expect(markup).toContain('aria-label="Checking Second"');
    expect(markup.match(/<button[^>]*aria-disabled="true"/g)).toHaveLength(1);
  });
  test("is for a stack of two or more", () => {
    const stack = { writeAccount: "h1", members: ["h1"], mirrorsSettings: true };
    expect(hasStackStrip(null)).toBe(false);
    expect(hasStackStrip({ ...stack, accounts: [accounts[0]!] })).toBe(false);
    expect(hasStackStrip({ ...stack, accounts })).toBe(true);
  });
});
