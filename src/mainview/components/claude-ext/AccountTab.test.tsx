/** The Account tab: what each state draws, and the sign-in's steps. Hooks run on ink's renderer (no DOM). */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Text } from "ink";
import { render } from "ink-testing-library";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EXT_ERROR_CODES, extErrorStatus, type AccountResponse, type ExtErrorBody, type ExtScope, type Overview } from "../../../shared/claude-ext.ts";
import type { Task } from "../../../shared/types.ts";
import { api as realApi, ApiError, ClaudeExtApiError } from "../../lib/api.ts";
import { ApiTransitError } from "../../lib/net-retry.ts";
import { __forTest, type ClaudeExtIntent, type ClaudeExtReadState } from "../../lib/claude-ext-store.ts";
import { RESTART_SESSION_NOTE, type IntentConfirm } from "../../lib/claude-ext-view.ts";
import type { AccountSignIn, AccountTabApi } from "./AccountTab.tsx";
import { confirms, declineStackQuestion, fakeConfirm, fakeToasts, mount as mountTab, row as serverRow, response, stackReplaces, textOf, toasts, until as untilShown, type Screen } from "./servers-test-host.ts";

fakeConfirm();
const { AccountTab, AccountTabView, readProblem, signInPhase, useAccountSignIn } = await import("./AccountTab.tsx");

const TASK: ExtScope = { task: "t1" };
const URLS = { automaticUrl: "https://sign-in.example/auto", manualUrl: "https://sign-in.example/manual" };
const account = (over: Partial<AccountResponse> = {}): AccountResponse => ({
  harnessId: "h1", label: "Work", claudeVersion: "2.1.350", account: { email: "someone@example.invalid", subscriptionType: "max" },
  sections: [{ title: "Session", rows: [{ label: "Model", value: "Example" }] }], stack: null, signIn: "none", ...over,
});
const overview = (over: Partial<Overview> = {}): Overview => ({
  session: "live", supported: true, pending: [], attention: [], asks: [], quiet: 0, waitingChanges: 0, restart: null, strict: null, holdOff: false, violations: [], ...over,
});
const refusal = (body: ExtErrorBody): ClaudeExtApiError => {
  expect(EXT_ERROR_CODES).toContain(body.code);
  return new ClaudeExtApiError(body.error, extErrorStatus(body.code), body);
};
const UNSUPPORTED = refusal({ error: "Only from a terminal.", code: "ext-signin-unsupported", terminal: true });

beforeEach(() => __forTest.reset());
afterEach(() => __forTest.reset());

const idleFlow = (over: Partial<AccountSignIn> = {}): AccountSignIn => ({
  phase: "none", addresses: null, problem: null, openFailed: null, code: "", codeError: null, codeSent: false, starting: false, sendingCode: false,
  start: async () => {}, openPage: async () => {}, setCode: () => {}, sendCode: async () => {}, openTerminal: async () => {}, ...over,
});

function view(read: Partial<ClaudeExtReadState<AccountResponse>>, flow: Partial<AccountSignIn> = {}, at: { scope?: ExtScope; overview?: Overview | null } = {}): string {
  return renderToStaticMarkup(
    <AccountTabView
      scope={at.scope ?? TASK}
      overview={at.overview ?? null}
      read={{ data: null, error: null, loading: false, reload: async () => {}, ...read }}
      flow={idleFlow(flow)}
    />,
  );
}
const has = (markup: string, testId: string): boolean => markup.includes(`data-testid="${testId}"`);
const button = (markup: string, testId: string): string => new RegExp(`<button[^>]*data-testid="${testId}".*?</button>`).exec(markup)?.[0] ?? "";

describe("what the tab draws", () => {
  test("loading is one line, with no button that could start anything", () => {
    const markup = view({ loading: true });
    expect(markup).toContain("Reading the account…");
    expect(markup).not.toContain("<button");
  });

  test("the status sections as given, also with a title or a label twice", () => {
    const rows = [{ label: "Setting", value: "one" }, { label: "Setting", value: "two" }];
    const markup = view({ data: account({ sections: [{ title: "Same", rows }, { title: "Same", rows: [{ label: "Path", value: "<b>x</b>" }] }] }) });
    expect(markup.match(/data-testid="claude-ext-account-status"/g)).toHaveLength(2);
    expect([...markup.matchAll(/<dt[^>]*>(.*?)<\/dt><dd[^>]*>(.*?)<\/dd>/g)].map((m) => [m[1], m[2]])).toEqual([["Setting", "one"], ["Setting", "two"], ["Path", "&lt;b&gt;x&lt;/b&gt;"]]);
    expect(has(view({ data: account({ sections: [] }) }), "claude-ext-account-no-status")).toBe(true);
  });

  test("who is signed in, and the button that fits", () => {
    const signedIn = view({ data: account() });
    expect(signedIn).toContain("Signed in as someone@example.invalid");
    expect(button(signedIn, "claude-ext-account-sign-in")).toContain("Sign in again");
    const out = view({ data: account({ account: null }) });
    expect(out).toContain('data-signed-in="false"');
    expect(button(out, "claude-ext-account-sign-in")).toMatch(/<\/svg>Sign in<\/button>/);
    expect(button(view({ data: account() }, { starting: true }), "claude-ext-account-sign-in")).toContain("disabled");
  });

  test("a failed read shows the server's message and Try again, and signing in stays possible", () => {
    const markup = view({ error: refusal({ error: "This needs Claude Code 9.9.9 or newer.", code: "ext-cli-too-old", needs: "9.9.9", version: "2.0.0" }) });
    expect(markup).toContain("This needs Claude Code 9.9.9 or newer. This account has 2.0.0.");
    expect(has(markup, "claude-ext-account-retry")).toBe(true);
    expect(has(markup, "claude-ext-account-sign-in")).toBe(true);
    expect(readProblem(new ApiError("database restarting", 503, {}))).toBe("database restarting");
    const stale = view({ data: account(), error: new Error("no answer") });
    expect(stale).toContain("may be out of date");
    expect(has(stale, "claude-ext-account-status")).toBe(true);
  });

  test("an open sign-in has Open in browser, Copy link, the link as text and a labelled code box", () => {
    const markup = view({ data: account({ signIn: "open" }) }, { phase: "open", addresses: { ...URLS, reread: true } });
    for (const id of ["open-browser", "copy-link", "link", "code", "send-code"]) expect(has(markup, `claude-ext-account-${id}`)).toBe(true);
    expect(markup).toContain(URLS.manualUrl);
    const code = /<input[^>]*data-testid="claude-ext-account-code"[^>]*>/.exec(markup)![0];
    expect(markup).toContain(`<label for="${/ id="([^"]+)"/.exec(code)![1]}"`);
    expect(button(markup, "claude-ext-account-send-code")).toContain('title="Paste the code first"');
    expect(button(markup, "claude-ext-account-sign-in")).toContain("Start again");
    expect(has(markup, "claude-ext-account-open-failed")).toBe(false);
  });

  test("a refused open says so and leaves the link", () => {
    const markup = view({ data: account() }, { phase: "open", openFailed: "Your browser did not open", addresses: { ...URLS, reread: true } });
    expect(has(markup, "claude-ext-account-open-failed")).toBe(true);
    expect(markup).toContain(URLS.manualUrl);
  });

  test("a sign-in started elsewhere has no link, and still takes a code", () => {
    const markup = view({ data: account({ signIn: "open" }) }, { phase: "open" });
    expect(has(markup, "claude-ext-account-copy-link")).toBe(false);
    expect(has(markup, "claude-ext-account-code")).toBe(true);
    expect(markup).toContain("start again for a new link");
  });

  test("the end: done, and failed with the reason", () => {
    expect(has(view({ data: account({ signIn: "done" }) }, { phase: "done" }), "claude-ext-account-sign-in-done")).toBe(true);
    const failed = view({ data: account({ signIn: "failed", signInError: "It was not finished in time." }) }, { phase: "failed" });
    expect(failed).toContain("It was not finished in time.");
    expect(has(failed, "claude-ext-account-code")).toBe(false);
  });

  test("done is not said beside the problem of a step", () => {
    const markup = view({ data: account({ signIn: "done" }) }, { phase: "done", problem: { title: "The code was not sent", message: "m", terminal: false } });
    expect(has(markup, "claude-ext-account-sign-in-done")).toBe(false);
  });

  test("Open in browser names the host it opens; an address that is no web page is shown with the reason, and neither opened nor copied", () => {
    const markup = view({ data: account({ signIn: "open" }) }, { phase: "open", addresses: { ...URLS, reread: true } });
    expect(markup).toMatch(/data-testid="claude-ext-account-open-host"[^>]*>Opens <span[^>]*>sign-in\.example<\/span>/);
    expect(has(markup, "claude-ext-account-link-refused")).toBe(false);
    const odd = view({ data: account({ signIn: "open" }) }, { phase: "open", addresses: { automaticUrl: "file:///x", manualUrl: "javascript:void(0)", reread: true } });
    for (const id of ["open-browser", "copy-link", "open-host"]) expect(has(odd, `claude-ext-account-${id}`)).toBe(false);
    expect(odd.match(/data-testid="claude-ext-account-link-refused"/g)).toHaveLength(1);
    expect(odd).toContain("Only a web address (http or https) is opened from here.");
    expect(odd).toContain("javascript:void(0)");
  });

  test("a terminal is offered only when this claude cannot sign in from here", () => {
    expect(has(view({ data: account() }, { problem: { title: "t", message: "m", terminal: true } }), "claude-ext-account-terminal")).toBe(true);
    expect(has(view({ data: account() }, { problem: { title: "t", message: "m", terminal: false } }), "claude-ext-account-terminal")).toBe(false);
  });

  test("Restart session only for a task whose session keeps the old sign-in; an older host changes nothing else", () => {
    const shown = (o: Partial<Overview>, scope: ExtScope = TASK) => has(view({ data: account() }, {}, { scope, overview: overview(o) }), "claude-ext-account-restart");
    expect(shown({ restart: "signed-in" })).toBe(true);
    expect(shown({ restart: "stale-server" })).toBe(false);
    expect(shown({ restart: "signed-in" }, { harness: "h1" })).toBe(false);
    // No session runs: the next one starts with the new sign-in anyway.
    expect(shown({ restart: "signed-in", session: "none" })).toBe(false);
    expect(view({ data: account() }, {}, { overview: overview({ supported: false }) })).toBe(view({ data: account() }));
  });

  test("the stack strip for an account in a stack", () => {
    const accounts = ["h1", "h2"].map((harnessId) => ({ harnessId, label: harnessId, isWriteAccount: harnessId === "h1", neverConnected: [] }));
    const stack = { writeAccount: "h1", members: ["h1", "h2"], mirrorsSettings: true, accounts };
    expect(has(view({ data: account({ stack }) }), "claude-ext-account-stack")).toBe(true);
    expect(has(view({ data: account() }), "claude-ext-account-stack")).toBe(false);
  });
});

describe("signInPhase", () => {
  test("after a start, the answer from before it is not believed, nor one that could not be read again", () => {
    const failed = { data: account({ signIn: "failed" }), error: null };
    expect(signInPhase(null, failed)).toBe("failed");
    expect(signInPhase({ reread: false }, failed)).toBe("open");
    expect(signInPhase({ reread: true }, { ...failed, error: new Error("x") })).toBe("open");
    expect(signInPhase({ reread: true }, failed)).toBe("failed");
    expect(signInPhase(null, { data: null, error: null })).toBe("none");
  });
});

describe("signing in", () => {
  async function until(done: () => boolean): Promise<void> {
    for (let i = 0; i < 400 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(done()).toBe(true);
  }

  function mount(a: { api?: Partial<AccountTabApi>; scope?: ExtScope; read?: Partial<ClaudeExtReadState<AccountResponse>>; intent?: ClaudeExtIntent | null; yes?: boolean } = {}) {
    const log: string[] = [];
    const asked: IntentConfirm[] = [];
    let flow!: AccountSignIn;
    let shown: ClaudeExtReadState<AccountResponse> = { data: account(), error: null, loading: false, ...a.read };
    const api: AccountTabApi = {
      startClaudeExtAccountSignIn: async () => (log.push("start"), URLS),
      submitClaudeExtAccountCode: async (_scope, { code }) => (log.push(`code ${code}`), { ok: true }),
      openExternal: async (url) => (log.push(`open ${url}`), { opened: true, url }),
      openHarnessTerminal: async (id) => (log.push(`terminal ${id}`), { ok: true }),
      getTask: async (id) => ({ id, agent: "agent-of-task" }) as Task,
      ...a.api,
    };
    const reads: (() => void)[] = [];
    /** Ends with the next `answer`, as the store's does. */
    const reload = (): Promise<void> => new Promise((resolve) => void reads.push(resolve));
    const Probe = ({ read, intent }: { read: ClaudeExtReadState<AccountResponse>; intent: ClaudeExtIntent | null }) => {
      flow = useAccountSignIn({
        scope: a.scope ?? TASK, read: { ...read, reload }, intent, api,
        onIntentDone: () => void log.push("intent done"),
        confirm: async (ask) => (asked.push(ask), a.yes ?? true),
      });
      return createElement(Text, null, flow.phase);
    };
    const draw = () => createElement(Probe, { read: shown, intent: a.intent ?? null });
    const app = render(draw());
    return {
      log, asked, app, flow: () => flow,
      answer(next: Partial<ClaudeExtReadState<AccountResponse>>) {
        shown = { ...shown, ...next };
        app.rerender(draw());
        for (const end of reads.splice(0)) end();
      },
    };
  }

  test("a start opens the automatic address, keeps both, and ends with the read that says so", async () => {
    const t = mount({ read: { data: account({ signIn: "failed" }) } });
    expect(t.flow().phase).toBe("failed");
    await t.flow().start();
    expect(t.log).toEqual(["start", `open ${URLS.automaticUrl}`]);
    await until(() => t.flow().addresses !== null);
    expect(t.flow().addresses).toMatchObject(URLS);
    expect(t.flow().openFailed).toBeNull();
    // Nothing was read since: "failed" is still about the one before.
    expect(t.flow().phase).toBe("open");
    t.answer({ data: account({ signIn: "open" }) });
    await until(() => t.flow().addresses?.reread === true);
    expect(t.flow().phase).toBe("open");
    t.answer({ data: account({ signIn: "done" }) });
    await until(() => t.flow().phase === "done" && t.flow().addresses === null);
    // Another one, opened elsewhere, does not get the old link back.
    t.answer({ data: account({ signIn: "open" }) });
    await until(() => t.flow().phase === "open");
    expect(t.flow().addresses).toBeNull();
    t.app.unmount();
  });

  test("a read that ends with nothing new is not taken for one made after the start", async () => {
    const t = mount({ read: { data: account({ signIn: "failed" }) } });
    await t.flow().start();
    await until(() => t.flow().addresses !== null);
    // The store's reload ends early, with the data it had, when a newer read replaced it.
    t.answer({});
    await Bun.sleep(10);
    expect(t.flow().phase).toBe("open");
    expect(t.flow().addresses).toMatchObject({ ...URLS, reread: false });
    t.answer({ data: account({ signIn: "failed" }) });
    await until(() => t.flow().phase === "failed" && t.flow().addresses === null);
    t.app.unmount();
  });

  test("the problem of a step is dropped once the sign-in ends well", async () => {
    const t = mount({
      read: { data: account({ signIn: "open" }) },
      api: { submitClaudeExtAccountCode: async () => { throw refusal({ error: "No sign-in is open for this account.", code: "not-found" }); } },
    });
    t.flow().setCode("abc");
    await until(() => t.flow().code === "abc");
    await t.flow().sendCode();
    await until(() => t.flow().problem !== null);
    t.answer({ data: account({ signIn: "done" }) });
    await until(() => t.flow().phase === "done");
    await until(() => t.flow().problem === null);
    t.app.unmount();
  });

  test("an address that is no web page is not opened by the start", async () => {
    const t = mount({ api: { startClaudeExtAccountSignIn: async () => (t.log.push("start"), { automaticUrl: "file:///x", manualUrl: URLS.manualUrl }) } });
    await t.flow().start();
    await until(() => t.flow().addresses !== null);
    expect(t.log).toEqual(["start"]);
    t.app.unmount();
  });

  test("a start the user cancelled when asked what the stack's other accounts would lose is no problem", async () => {
    const t = mount({ api: { startClaudeExtAccountSignIn: async () => { throw stackReplaces(); } } });
    const started = t.flow().start();
    await declineStackQuestion();
    await started;
    expect([t.flow().problem, t.flow().addresses, t.flow().phase]).toEqual([null, null, "none"]);
    t.app.unmount();
  });

  for (const [name, openExternal, says] of [
    ["says no", async (url: string) => ({ opened: false, url }), "Your browser did not open"],
    // Why is not lost.
    ["is refused by a core with no screen", async () => { throw new ApiError("not available", 501, {}); }, "Your browser did not open: not available"],
  ] as const) {
    test(`a browser that does not open (${name}) leaves the sign-in open`, async () => {
      const t = mount({ api: { openExternal }, read: { data: account({ signIn: "open" }) } });
      await t.flow().start();
      await until(() => t.flow().openFailed !== null);
      expect(t.flow().openFailed).toBe(says);
      expect(t.flow().phase).toBe("open");
      expect(t.flow().addresses).toMatchObject(URLS);
      expect(t.flow().problem).toBeNull();
      t.app.unmount();
    });
  }

  test("a browser that refuses the page of an earlier start says nothing about the one started since", async () => {
    const opens: ((opened: boolean) => void)[] = [];
    const t = mount({ api: { openExternal: (url) => new Promise((resolve) => void opens.push((opened) => resolve({ opened, url }))) } });
    const first = t.flow().start();
    await until(() => opens.length === 1);
    const second = t.flow().start();
    await until(() => opens.length === 2);
    opens[1]!(true);
    await second;
    opens[0]!(false);
    await first;
    await Bun.sleep(10);
    expect(t.flow().openFailed).toBeNull();
    t.app.unmount();
  });

  test("a claude that cannot sign in from here: the terminal opens on the account that was asked", async () => {
    const api = { startClaudeExtAccountSignIn: async () => { throw UNSUPPORTED; } };
    for (const [at, id] of [
      [{ scope: TASK }, "h1"],
      [{ scope: { harness: "h9" } as ExtScope }, "h9"],
      // Such a claude cannot answer the read either, so the account is not known from it.
      [{ scope: TASK, read: { data: null, error: new Error("too old") } }, "agent-of-task"],
    ] as const) {
      const t = mount({ api, ...at });
      await t.flow().start();
      await until(() => t.flow().problem !== null);
      expect(t.flow().problem).toEqual({ title: "The sign-in was not started", message: "Only from a terminal.", terminal: true });
      expect(t.log).not.toContain(`open ${URLS.automaticUrl}`);
      await t.flow().openTerminal();
      expect(t.log).toContain(`terminal ${id}`);
      t.app.unmount();
    }
  });

  test("a code is sent trimmed and then forgotten; a wrong one is said at the field and kept", async () => {
    let refuse: Error | null = refusal({ error: "Paste the whole code", code: "invalid" });
    const sent: string[] = [];
    const t = mount({
      read: { data: account({ signIn: "open" }) },
      api: { submitClaudeExtAccountCode: async (_s, { code }) => { if (refuse) throw refuse; sent.push(code); return { ok: true }; } },
    });
    t.flow().setCode("  ");
    await until(() => t.flow().code === "  ");
    await t.flow().sendCode();
    expect(sent).toEqual([]);
    expect(t.flow().codeError).toBeNull();
    t.flow().setCode(" abc#def ");
    await until(() => t.flow().code === " abc#def ");
    await t.flow().sendCode();
    await until(() => t.flow().codeError === "Paste the whole code");
    expect(t.flow().code).toBe(" abc#def ");
    expect(t.flow().problem).toBeNull();
    refuse = refusal({ error: "No sign-in is open for this account.", code: "not-found" });
    await t.flow().sendCode();
    await until(() => t.flow().problem?.message === "No sign-in is open for this account.");
    expect(t.flow().codeError).toBeNull();
    refuse = null;
    await t.flow().sendCode();
    await until(() => t.flow().codeSent);
    expect(sent).toEqual(["abc#def"]);
    expect(t.flow().code).toBe("");
    expect(t.flow().problem).toBeNull();
    t.app.unmount();
  });

  test("a code refused after the tab was left is told by a toast", async () => {
    const undo = fakeToasts();
    try {
      let refuse!: (e: Error) => void;
      const t = mount({
        read: { data: account({ signIn: "open" }) },
        api: { submitClaudeExtAccountCode: () => new Promise((_ok, no) => (refuse = no)) },
      });
      t.flow().setCode("abc");
      await until(() => t.flow().code === "abc");
      const sent = t.flow().sendCode();
      await until(() => refuse !== undefined);
      t.app.unmount();
      refuse(refusal({ error: "Paste the whole code", code: "invalid" }));
      await sent;
      expect(toasts.map((x) => x.title)).toEqual(["The code was not sent"]);
    } finally {
      undo();
    }
  });

  test("a step whose answer was lost names what it was about, in the tab and in a toast", async () => {
    const lost = async (): Promise<never> => {
      throw new ApiTransitError("request to http://127.0.0.1:1/x failed");
    };
    const undo = fakeToasts();
    try {
      const started = mount({ api: { startClaudeExtAccountSignIn: lost } });
      await started.flow().start();
      await until(() => started.flow().problem !== null);
      expect(started.flow().problem!.title).toBe("The sign-in may or may not have been started.");
      started.app.unmount();

      const coded = mount({ api: { submitClaudeExtAccountCode: lost }, read: { data: account({ signIn: "open" }) } });
      coded.flow().setCode("abc");
      await until(() => coded.flow().code === "abc");
      await coded.flow().sendCode();
      await until(() => coded.flow().problem !== null);
      expect(coded.flow().problem!.title).toBe("The code may or may not have been sent.");
      coded.app.unmount();

      const terminal = mount({ api: { openHarnessTerminal: lost } });
      await terminal.flow().openTerminal();
      terminal.app.unmount();
      // Left before the start ended: the toast names it too.
      let end!: (e: Error) => void;
      const left = mount({ api: { startClaudeExtAccountSignIn: () => new Promise((_ok, no) => (end = no)) } });
      const sent = left.flow().start();
      await until(() => end !== undefined);
      left.app.unmount();
      end(new ApiTransitError("x"));
      await sent;
      expect(toasts.map((x) => x.title)).toEqual(["The terminal may or may not have been opened.", "The sign-in may or may not have been started."]);
    } finally {
      undo();
    }
  });

  test("/login asks once, after the read, naming the account, and starts only on yes", async () => {
    for (const yes of [false, true]) {
      const t = mount({ intent: { kind: "login" }, yes, read: { data: null, loading: true } });
      expect(t.asked).toEqual([]);
      t.answer({ data: account(), loading: false });
      await until(() => t.asked.length === 1);
      expect(t.asked[0]!.description).toContain("Work (now someone@example.invalid)");
      t.answer({ data: account({ label: "Other" }) });
      if (yes) await until(() => t.log.includes("start"));
      else await new Promise((resolve) => setImmediate(resolve));
      expect(t.asked).toHaveLength(1);
      expect(t.log.filter((l) => l === "intent done")).toHaveLength(1);
      expect(t.log.includes("start")).toBe(yes);
      t.app.unmount();
    }
  });

  test("another intent is taken and asks nothing", async () => {
    const t = mount({ intent: { kind: "focus", focus: "x" } });
    await until(() => t.log.includes("intent done"));
    expect(t.asked).toEqual([]);
    t.app.unmount();
  });
});

describe("the mounted tab", () => {
  const stack = {
    writeAccount: "h1", members: ["h1", "h2"], mirrorsSettings: true,
    accounts: ["h1", "h2"].map((harnessId) => ({ harnessId, label: harnessId, isWriteAccount: harnessId === "h1", neverConnected: [] })),
  };
  let answer: AccountResponse | Error;
  let reply: (name: string) => unknown;
  let sent: unknown[][];
  let reads: number;
  let restore: (() => void)[];
  let screen: Screen | null;

  beforeEach(() => {
    confirms.asked.length = 0;
    confirms.answer = true;
    answer = account();
    sent = [];
    reads = 0;
    screen = null;
    reply = (name) => (name === "start" ? URLS : name === "openExternal" ? { opened: true, url: "" } : name === "servers" ? response([serverRow("docs", { status: "needs-auth" })]) : { ok: true });
    restore = [fakeToasts()];
    const put = (name: keyof typeof realApi, fn: unknown): void => {
      const was = realApi[name];
      (realApi as Record<string, unknown>)[name] = fn;
      restore.push(() => void ((realApi as Record<string, unknown>)[name] = was));
    };
    put("getClaudeExtAccount", async (scope: ExtScope) => {
      if ("harness" in scope) sent.push(["account", scope]);
      else reads++;
      if (answer instanceof Error) throw answer;
      return structuredClone(answer);
    });
    for (const [method, name] of Object.entries({
      startClaudeExtAccountSignIn: "start", submitClaudeExtAccountCode: "code", openExternal: "openExternal", openHarnessTerminal: "terminal",
      restartClaudeExtSession: "restart", listClaudeExtServers: "servers",
    })) {
      put(method as keyof typeof realApi, async (...args: unknown[]) => {
        sent.push([name, ...args]);
        const given = await reply(name);
        if (given instanceof Error) throw given;
        return given;
      });
    }
  });
  afterEach(async () => {
    await screen?.unmount();
    for (const undo of restore.reverse()) undo();
  });
  async function open(over: Partial<Overview> | null = null): Promise<Screen> {
    const s = await mountTab(<AccountTab scope={TASK} overview={over && overview(over)} intent={null} onIntentDone={() => {}} />);
    screen = s;
    await untilShown("the account was read", () => !s.has("claude-ext-account-loading"));
    return s;
  }

  test("Check asks the account of its own row, shows what it found, and reads the tab again", async () => {
    answer = account({ stack });
    const s = await open();
    const before = reads;
    await s.press("claude-ext-account-check-h2");
    await untilShown("the result", () => textOf(s.get("claude-ext-account-stack-h2")).includes("Needs a sign-indocs"));
    // A look: its requests carry the read lane's signal.
    expect(sent).toEqual([["account", { harness: "h2" }], ["servers", { harness: "h2" }, { signal: expect.any(AbortSignal) }]]);
    expect(textOf(s.get("claude-ext-account-stack-h1"))).not.toContain("Needs a sign-in");
    await untilShown("another read", () => reads > before);
  });

  test("a check that failed says so at its row, in the words every tab uses", async () => {
    answer = account({ stack });
    reply = () => new Error("bad\u202eserver");
    const s = await open();
    await s.press("claude-ext-account-check-h2");
    await untilShown("the error", () => s.has("claude-ext-account-check-error-h2"));
    expect(textOf(s.get("claude-ext-account-check-error-h2"))).toBe("The account was not checked. bad\\u202eserver");
    reply = () => new ApiTransitError("request to http://127.0.0.1:1/x failed");
    await s.press("claude-ext-account-check-h2");
    await untilShown("the lost answer", () => s.has("claude-ext-account-check-error-h2"));
    expect(textOf(s.get("claude-ext-account-check-error-h2"))).toMatch(/^The account was not checked\. The connection was lost before the answer came\. Try again\./);
  });

  test("Restart session asks with the same words as the Servers tab; no sends nothing, yes restarts this task", async () => {
    const s = await open({ restart: "signed-in" });
    confirms.answer = false;
    await s.press("claude-ext-account-restart-button");
    expect(confirms.asked).toEqual([{ title: "Restart this session?", text: RESTART_SESSION_NOTE, confirmLabel: "Restart session", destructive: false }]);
    expect(sent).toEqual([]);
    confirms.answer = true;
    await s.press("claude-ext-account-restart-button");
    await untilShown("the end", () => toasts.length > 0);
    expect(sent).toEqual([["restart", "t1"]]);
    expect(toasts).toMatchObject([{ kind: "success", title: "The session has ended" }]);
  });

  test("a restart that failed is told until it is read; one whose answer was lost is not called failed", async () => {
    const s = await open({ restart: "signed-in" });
    for (const [e, title] of [
      [refusal({ error: "Claude is working.", code: "ext-busy" }), "The session was not restarted"],
      [new ApiTransitError("x"), "The session may or may not have been restarted."],
    ] as const) {
      toasts.length = 0;
      reply = () => e;
      await s.press("claude-ext-account-restart-button");
      await untilShown("the toast", () => toasts.length > 0);
      expect(toasts).toMatchObject([{ kind: "error", title, stays: true }]);
    }
  });

  test("Sign in, Open in browser, Copy link and the code each do their own thing", async () => {
    const copied: string[] = [];
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => void copied.push(text) } });
    restore.push(() => (clipboard ? Object.defineProperty(navigator, "clipboard", clipboard) : Reflect.deleteProperty(navigator, "clipboard")));
    const s = await open();
    answer = account({ signIn: "open" });
    await s.press("claude-ext-account-sign-in");
    await untilShown("the link", () => s.has("claude-ext-account-link"));
    expect(sent).toEqual([["start", TASK], ["openExternal", URLS.automaticUrl]]);
    sent = [];
    await s.press("claude-ext-account-open-browser");
    expect(sent).toEqual([["openExternal", URLS.automaticUrl]]);
    await s.press("claude-ext-account-copy-link");
    expect(copied).toEqual([URLS.manualUrl]);
    await s.type("claude-ext-account-code", " abc#def ");
    sent = [];
    await s.submit("claude-ext-account-code-form");
    await untilShown("the code was sent", () => s.text().includes("The code was sent."));
    expect(sent).toEqual([["code", TASK, { code: "abc#def" }]]);
  });

  test("the link names where it goes, and what is copied is the address that was checked", async () => {
    const copied: string[] = [];
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => void copied.push(text) } });
    restore.push(() => (clipboard ? Object.defineProperty(navigator, "clipboard", clipboard) : Reflect.deleteProperty(navigator, "clipboard")));
    const s = await open();
    answer = account({ signIn: "open" });
    reply = (name) => (name === "start" ? { automaticUrl: URLS.automaticUrl, manualUrl: "https://other.example/manual?a=\u202eb" } : { opened: true });
    await s.press("claude-ext-account-sign-in");
    await untilShown("the link", () => s.has("claude-ext-account-link"));
    await s.press("claude-ext-account-copy-link");
    expect(copied).toEqual(["https://other.example/manual?a=%E2%80%AEb"]);
    expect(textOf(s.get("claude-ext-account-link-host"))).toBe("Goes to other.example");
  });

  test("a start that failed is headed by what did not happen, and offers the terminal, whose failure is told", async () => {
    const s = await open();
    reply = (name) => (name === "start" ? UNSUPPORTED : new Error("no terminal app"));
    await s.press("claude-ext-account-sign-in");
    await untilShown("the error", () => s.has("claude-ext-account-sign-in-error"));
    expect(textOf(s.get("claude-ext-account-sign-in-error"))).toContain("The sign-in was not startedOnly from a terminal.");
    await s.press("claude-ext-account-terminal");
    await untilShown("the toast", () => toasts.length > 0);
    expect(sent.at(-1)).toEqual(["terminal", "h1"]);
    expect(toasts).toMatchObject([{ kind: "error", title: "The terminal did not open", text: "no terminal app", stays: true }]);
  });

  test("a browser whose answer was lost may have opened, and is not said not to have", async () => {
    const s = await open();
    answer = account({ signIn: "open" });
    reply = (name) => (name === "start" ? URLS : new ApiTransitError("x"));
    await s.press("claude-ext-account-sign-in");
    await untilShown("the notice", () => s.has("claude-ext-account-open-failed"));
    // One sentence that names what may have happened, with one full stop.
    expect(textOf(s.get("claude-ext-account-open-failed"))).toStartWith("The sign-in page may or may not have been opened in your browser. Try");
  });

  test("a start that fails after the tab was left is told by a toast that stays", async () => {
    const s = await open();
    let fail!: (e: Error) => void;
    reply = () => new Promise((resolve) => (fail = resolve));
    await s.press("claude-ext-account-sign-in");
    await s.unmount();
    expect(toasts).toEqual([]);
    fail(new Error("no"));
    await untilShown("the toast", () => toasts.length > 0);
    expect(toasts).toMatchObject([{ kind: "error", title: "The sign-in was not started", text: "no", stays: true }]);
  });

  test("Try again reads the account again", async () => {
    answer = new Error("no answer");
    const s = await open();
    answer = account();
    await s.press("claude-ext-account-retry");
    await untilShown("the account", () => s.has("claude-ext-account-who"));
    expect(s.has("claude-ext-account-error")).toBe(false);
  });

  test("text from Claude and from files is written out where it hides or reorders", async () => {
    answer = account({
      signIn: "failed", signInError: "why\u202e", account: { email: "x\u202ey@example.invalid", organization: "Or\u202eg" },
      sections: [{ title: "Ti\u202etle", rows: [{ label: "La\u202ebel", value: "/a\u202eb\nsecond" }] }],
    });
    const s = await open();
    expect(s.text()).not.toContain("\u202e");
    for (const shown of ["why\\u202e", "x\\u202ey@", "Or\\u202eg", "Ti\\u202etle", "La\\u202ebel", "/a\\u202eb\nsecond"]) expect(s.text()).toContain(shown);
  });
});
