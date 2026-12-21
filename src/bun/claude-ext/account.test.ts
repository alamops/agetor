// The Account tab (docs/plans/claude-mcp-plugins-parity.md §7.3, T13e). The fake child behaves as Claude was measured (F14 to
// F17, F25) and as the SDK reads: a second sign-in replaces the first and ends its wait, a code with another state is refused,
// the account details are those of the child's start, and a closed child fails every call that waits. The fake sessions keep the
// contract of `ExtSessions`: a stale child is not handed out again and closes when it is idle and no sign-in is open on it.

import { describe, expect, spyOn, test } from "bun:test";
import type { AccountSignInResponse, ClaudeAccountInfo, ClaudeExtOp, ExtStackView, Overview } from "../../shared/claude-ext.ts";
import type { Harness, Task } from "../../shared/types.ts";
import { makeAccount, type AccountDeps } from "./account.ts";
import { ExtError, type ExtErrorCode, type ExtSession } from "./types.ts";

interface Flow {
  state: string;
  promise: Promise<{ done: boolean }>;
  resolve(r: { done: boolean }): void;
  reject(e: Error): void;
}

/** What the account's credentials are; a child reads them once, at its start. */
interface Login {
  account: ClaudeAccountInfo;
}

class FakeChild implements ExtSession {
  readonly kind = "child";
  readonly purpose = "manager";
  readonly cwd = "/neutral";
  readonly repoKey = null;
  readonly calls: { op: ClaudeExtOp; args: unknown; timeoutMs?: number }[] = [];
  readonly account: ClaudeAccountInfo;
  /** Ops this `claude` answers with a failure. */
  fail = new Map<ClaudeExtOp, Error>();
  /** When set, `login-start` answers only once it is resolved. */
  gate: Promise<void> | null = null;
  infoGate: Promise<void> | null = null;
  closed = false;
  stale = false;
  inFlight = 0;
  /** Open sign-ins, by owner. */
  readonly open = new Set<string>();
  private flow: Flow | null = null;
  private readonly died = Promise.withResolvers<never>();
  private flows = 0;

  constructor(readonly harnessId: string, private readonly login: Login) {
    this.account = { ...login.account };
    this.died.promise.catch(() => {});
  }

  async call<T>(op: ClaudeExtOp, args?: unknown, opts?: { timeoutMs?: number }): Promise<T> {
    this.calls.push({ op, args, ...(opts?.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }) });
    if (this.closed) throw new ExtError("ext-no-session", "the session ended");
    this.inFlight += 1;
    try {
      return (await Promise.race([this.answer(op, args), this.died.promise])) as T;
    } finally {
      this.inFlight -= 1;
      this.reap();
    }
  }

  reap(): void {
    if (this.stale && !this.closed && this.inFlight === 0 && this.open.size === 0) this.die();
  }

  private async answer(op: ClaudeExtOp, args: unknown): Promise<unknown> {
    const failure = this.fail.get(op);
    if (failure) throw failure;
    switch (op) {
      case "info":
        await this.infoGate;
        return { sections: [{ title: "Session", rows: [{ label: "Version", value: "2.1.350" }] }], account: this.account };
      case "capabilities":
        return { claudeVersion: "2.1.350" };
      case "login-start": {
        await this.gate;
        this.flow?.reject(new ExtError("ext-claude-failed", "This sign-in was replaced by a newer one"));
        const state = `state-${++this.flows}`;
        this.flow = { state, ...Promise.withResolvers<{ done: boolean }>() };
        this.flow.promise.catch(() => {});
        return { manualUrl: `https://login.invalid/manual?state=${state}`, automaticUrl: `https://login.invalid/auto?state=${state}` };
      }
      case "login-code": {
        const { code, state } = args as { code: string; state: string };
        if (!this.flow || state !== this.flow.state) throw new ExtError("ext-claude-failed", `Invalid authorization code ${code} or state`);
        if (code === "bad-code-0001") this.flow.reject(new ExtError("ext-claude-failed", "Token exchange failed (400): Bad Request"));
        else this.finishInBrowser();
        return null;
      }
      case "login-wait":
        if (!this.flow) throw new ExtError("ext-claude-failed", "No active sign-in");
        return this.flow.promise;
      default:
        throw new Error(`unexpected op ${op}`);
    }
  }

  finishInBrowser(): void {
    this.login.account = { email: "new@example.invalid" };
    this.flow!.resolve({ done: true });
  }

  expire(): void {
    this.flow!.reject(new ExtError("ext-not-confirmed", "no answer in time"));
  }

  refuse(message: string): void {
    this.flow!.reject(new ExtError("ext-claude-failed", message));
  }

  die(): void {
    this.closed = true;
    this.died.reject(new ExtError("ext-no-session", "the session ended"));
  }

  ops(): ClaudeExtOp[] {
    return this.calls.map((c) => c.op);
  }
}

const NOW = 1_000_000;
const TEN_MINUTES = 10 * 60_000;
const A = "acct-a";
const B = "acct-b";
const C = "acct-c";

const harness = (id: string, kind: Harness["kind"] = "claude-code"): Harness => ({ id, kind, label: `Label ${id}`, home: `/accounts/${id}` }) as Harness;
const liveSession = (taskId: string, harnessId: string): ExtSession => ({
  kind: "live",
  taskId,
  harnessId,
  cwd: "/work",
  repoKey: null,
  call: async () => {
    throw new Error("the account is never read from a task's session");
  },
});

/** An account's `.claude.json`, by account: what it stores, never a credential of Claude's. */
type AccountFiles = Record<string, unknown>;

function setup(opts: { stack?: ExtStackView; seen?: Record<string, string[]>; live?: ExtSession[]; login?: ClaudeAccountInfo; files?: AccountFiles } = {}) {
  const login: Login = { account: opts.login ?? { email: "old@example.invalid" } };
  /** What Claude's files say when it is not what a new child reports. */
  const disk: { email?: string | null } = {};
  const children: FakeChild[] = [];
  const holds: { session: ExtSession; until: number }[] = [];
  const stale: (string[] | null)[] = [];
  const refreshed: string[] = [];
  const restarts: { taskId: string; reason: Overview["restart"] }[] = [];
  const changed: string[] = [];
  const live = opts.live ?? [];
  const clock = { now: NOW };
  const deps: AccountDeps = {
    sessions: {
      async accountChild(harnessId) {
        const open = children.find((c) => c.harnessId === harnessId && !c.closed && !c.stale);
        if (open) return open;
        const child = new FakeChild(harnessId, login);
        children.push(child);
        return child;
      },
      live: (filter) => live.filter((s) => !filter?.harnessIds || filter.harnessIds.includes(s.harnessId)),
      holdOpen(session, until, owner) {
        holds.push({ session, until });
        const child = session as FakeChild;
        if (until > 0) child.open.add(owner);
        else child.open.delete(owner);
        child.reap();
      },
      staleChildren(harnessIds) {
        stale.push(harnessIds);
        for (const c of children) {
          if (harnessIds && !harnessIds.includes(c.harnessId)) continue;
          c.stale = true;
          c.reap();
        }
      },
    },
    notices: {
      setRestart: (taskId, reason) => void restarts.push({ taskId, reason }),
      changed: (harnessId) => void changed.push(harnessId),
    },
    census: { scheduleRefresh: (harnessId) => void refreshed.push(harnessId) },
    getTask: async (id) => (id === "gone" ? null : ({ id, agent: id === "codex-task" ? "codex" : A } as Task)),
    getHarness: async (id) => (id === "missing" ? null : harness(id, id === "codex" ? "codex" : "claude-code")),
    stackView: async (id) => (opts.stack?.members.includes(id) ? opts.stack : null),
    seenServers: async (id) => (opts.seen?.[id] ?? []).map((serverName) => ({ serverName })),
    emailOnDisk: () => (disk.email === undefined ? (login.account.email ?? null) : disk.email),
    readAccountJson: async (file) => {
      const id = /^\/accounts\/([^/]+)\/\.claude\.json$/.exec(file)?.[1];
      if (id === undefined) throw new Error(`not an account's file: ${file}`);
      const found = opts.files?.[id];
      if (found instanceof Error) throw found;
      return found ?? null;
    },
    now: () => clock.now,
  };
  const account = makeAccount(deps);
  return { account, deps, children, holds, stale, refreshed, restarts, changed, live, clock, login, disk };
}

/** Lets every answer that is already decided be taken: the fakes wait on nothing but promises. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

async function refusal(work: Promise<unknown>, code: ExtErrorCode): Promise<ExtError> {
  const err = await work.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ExtError);
  expect((err as ExtError).code).toBe(code);
  return err as ExtError;
}

const stateOf = (urls: AccountSignInResponse): string => new URL(urls.manualUrl).searchParams.get("state")!;

describe("get", () => {
  test("answers the status sections, the account and the version", async () => {
    const t = setup();
    const r = await t.account.get({ harness: A });
    expect(r).toEqual({
      harnessId: A,
      label: `Label ${A}`,
      claudeVersion: "2.1.350",
      account: { email: "old@example.invalid" },
      sections: [{ title: "Session", rows: [{ label: "Version", value: "2.1.350" }] }],
      stack: null,
      signIn: "none",
    });
  });

  test("a signed-out account has no account details", async () => {
    expect((await setup({ login: {} }).account.get({ harness: A })).account).toBeNull();
  });

  test("a task is answered by its account's child, never by its own session", async () => {
    const t = setup({ live: [liveSession("t1", A)] });
    expect((await t.account.get({ task: "t1" })).harnessId).toBe(A);
    expect(t.children.map((c) => c.harnessId)).toEqual([A]);
  });

  test("a task whose session still runs on another account shows that account", async () => {
    expect((await setup({ live: [liveSession("t1", B)] }).account.get({ task: "t1" })).harnessId).toBe(B);
  });

  test("a child that ended under the read is replaced once", async () => {
    const t = setup();
    const child = (await t.deps.sessions.accountChild(A)) as FakeChild;
    child.fail.set("info", new ExtError("ext-no-session", "the session ended"));
    const accountChild = t.deps.sessions.accountChild;
    let asked = 0;
    t.deps.sessions.accountChild = async (id) => {
      asked += 1;
      if (asked === 2) child.closed = true;
      return accountChild(id);
    };
    expect((await t.account.get({ harness: A })).account).toEqual({ email: "old@example.invalid" });
    expect(asked).toBe(2);

    asked = -100;
    for (const c of t.children) c.fail.set("info", new ExtError("ext-no-session", "the session ended"));
    await refusal(t.account.get({ harness: A }), "ext-no-session");
    expect(asked).toBe(-98);
  });

  test("a sign-in made in a terminal is seen: the child of before is replaced", async () => {
    const t = setup();
    await t.account.get({ harness: A });
    t.login.account = { email: "terminal@example.invalid" };
    const answer = await t.account.get({ harness: A });
    expect(answer.account).toEqual({ email: "terminal@example.invalid" });
    expect(answer.signIn).toBe("none");
    expect(t.stale).toEqual([[A]]);
    expect(t.refreshed).toEqual([A]);
    await t.account.get({ harness: A });
    expect(t.children).toHaveLength(2);

    // Signed out there.
    t.login.account = {};
    expect((await t.account.get({ harness: A })).account).toBeNull();
    expect(t.children).toHaveLength(3);
  });

  test("two reads at once after it both answer with the new account", async () => {
    const t = setup();
    await t.account.get({ harness: A });
    t.login.account = { email: "terminal@example.invalid" };
    const answers = await Promise.all([t.account.get({ harness: A }), t.account.get({ harness: A })]);
    expect(answers.map((a) => a.account?.email)).toEqual(["terminal@example.invalid", "terminal@example.invalid"]);
    expect(t.stale).toEqual([[A]]);
  });

  test("a difference that stays, as with an API key, costs one new child and no more", async () => {
    const t = setup({ login: { apiKeySource: "ANTHROPIC_API_KEY" } });
    t.disk.email = "left-over@example.invalid";
    for (let i = 0; i < 3; i++) expect((await t.account.get({ harness: A })).account).toEqual({ apiKeySource: "ANTHROPIC_API_KEY" });
    expect(t.children).toHaveLength(2);
    expect(t.stale).toEqual([[A]]);
  });

  test("the same address in other capitals is the same account", async () => {
    const t = setup();
    t.disk.email = "Old@Example.invalid";
    await t.account.get({ harness: A });
    expect(t.stale).toEqual([]);
  });

  test("while a sign-in is open its child stays, whatever the files say", async () => {
    const t = setup();
    const urls = await t.account.startSignIn({ harness: A });
    t.disk.email = "terminal@example.invalid";
    expect((await t.account.get({ harness: A })).signIn).toBe("open");
    expect(t.stale).toEqual([]);
    await t.account.submitCode({ harness: A }, { code: "good-code-0001", state: stateOf(urls) });
    expect(t.children[0]!.ops()).toContain("login-code");
  });

  test("a claude without the status request says so", async () => {
    const t = setup();
    ((await t.deps.sessions.accountChild(A)) as FakeChild).fail.set("info", new ExtError("ext-cli-too-old", "needs a newer version", { needs: "2.1.348", version: "2.0.0" }));
    await refusal(t.account.get({ harness: A }), "ext-cli-too-old");
  });

  test("refuses a task or account that is gone or is not Claude's, and starts nothing for it", async () => {
    const t = setup();
    await refusal(t.account.get({ task: "gone" }), "not-found");
    await refusal(t.account.get({ harness: "missing" }), "not-found");
    await refusal(t.account.get({ task: "codex-task" }), "invalid");
    await refusal(t.account.startSignIn({ harness: "codex" }), "invalid");
    expect(t.children).toEqual([]);
  });
});

describe("the stack view", () => {
  // The first account is named, not assumed from the order.
  const stack: ExtStackView = { writeAccount: B, members: [A, B, C], mirrorsSettings: false };
  const seen = { [A]: ["github", "docs", "docs", "open"], [B]: ["github", "own"], [C]: [] };

  /** A server at an address whose sign-in is set up, as `claude mcp add --client-id` stores it. */
  const remote = (url: string, headers?: Record<string, string>) => ({ type: "http", url, oauth: { clientId: "client" }, ...(headers ? { headers } : {}) });
  const files: AccountFiles = {
    [A]: { mcpServers: { own: remote("https://own.invalid/mcp") } },
    // Defined to run as a program here, so nothing signs in to it.
    [B]: { mcpServers: { docs: { type: "stdio", command: "docs-server" } } },
    // A header of the user's own is a credential; a repository's entry signs in like the user's.
    [C]: {
      mcpServers: { docs: remote("https://docs.invalid/mcp"), github: remote("https://github.invalid/mcp", { Authorization: "Bearer x" }) },
      projects: { "/repo": { mcpServers: { own: { type: "sse", url: "https://own.invalid/sse", oauth: { callbackPort: 8080 } } } } },
    },
  };

  test("lists, for every account, the servers it stores that sign in and that connected only elsewhere", async () => {
    const t = setup({ stack, seen, files });
    const r = await t.account.get({ harness: B });
    expect(r.harnessId).toBe(B);
    expect(r.stack).toEqual({
      ...stack,
      accounts: [
        { harnessId: A, label: `Label ${A}`, isWriteAccount: false, neverConnected: ["own"] },
        { harnessId: B, label: `Label ${B}`, isWriteAccount: true, neverConnected: [] },
        { harnessId: C, label: `Label ${C}`, isWriteAccount: false, neverConnected: ["docs", "own"] },
      ],
    });
    // Only the account that was asked about needs a child.
    expect(t.children.map((c) => c.harnessId)).toEqual([B]);
  });

  test("a server at an address with no sign-in set up may need none, so it is not said to need one", async () => {
    const open = { type: "http", url: "https://open.invalid/mcp" };
    const t = setup({ stack, seen, files: { ...files, [C]: { ...files[C] as object, mcpServers: { open } } } });
    const r = await t.account.get({ harness: B });
    expect(r.stack?.accounts.find((m) => m.harnessId === C)?.neverConnected).toEqual(["own"]);
  });

  test("an account whose file is missing, unreadable or not an object is said to need no sign-in", async () => {
    for (const file of [undefined, new Error("EACCES"), "[]", [1], { mcpServers: [remote("https://own.invalid/mcp")] }]) {
      const t = setup({ stack, seen, files: { ...files, [C]: file } });
      const r = await t.account.get({ harness: B });
      expect(r.stack?.accounts.find((m) => m.harnessId === C)?.neverConnected).toEqual([]);
    }
  });
});

describe("sign-in", () => {
  test("answers both addresses and keeps the child open while it waits", async () => {
    const t = setup();
    const urls = await t.account.startSignIn({ task: "t1" });
    expect(urls).toEqual({ automaticUrl: "https://login.invalid/auto?state=state-1", manualUrl: "https://login.invalid/manual?state=state-1" });
    const child = t.children[0]!;
    expect(t.holds).toEqual([{ session: child, until: NOW + TEN_MINUTES }]);
    expect(child.calls.at(-1)).toEqual({ op: "login-wait", args: undefined, timeoutMs: TEN_MINUTES });
    expect((await t.account.get({ harness: A })).signIn).toBe("open");
    expect(t.changed).toEqual([]);
  });

  test("finishing in the browser marks this account's running sessions, and the account is read anew", async () => {
    const t = setup({ live: [liveSession("t1", A), liveSession("t2", B), liveSession("t3", A)] });
    await t.account.startSignIn({ harness: A });
    const child = t.children[0]!;
    const told = t.deps.notices.changed;
    t.deps.notices.changed = (harnessId) => {
      // Who reads now must get a new child.
      expect(t.stale).toEqual([[A]]);
      told(harnessId);
    };
    child.finishInBrowser();
    await settle();
    expect(t.restarts).toEqual([{ taskId: "t1", reason: "signed-in" }, { taskId: "t3", reason: "signed-in" }]);
    expect(t.changed).toEqual([A]);
    expect(t.holds.at(-1)).toEqual({ session: child, until: 0 });
    expect(t.stale).toEqual([[A]]);
    expect(t.refreshed).toEqual([A]);
    expect(child.closed).toBe(true);
    const r = await t.account.get({ harness: A });
    expect(r.signIn).toBe("done");
    expect(r.signInError).toBeUndefined();
    expect(r.account).toEqual({ email: "new@example.invalid" });
  });

  test("the pasted code goes to the child that started the sign-in and completes it", async () => {
    for (const join of [true, false]) {
      const t = setup();
      const state = stateOf(await t.account.startSignIn({ harness: A }));
      await t.account.submitCode({ harness: A }, join ? { code: ` one-time-code-77#${state} ` } : { code: "one-time-code-77", state });
      await settle();
      expect(t.children[0]!.calls.find((c) => c.op === "login-code")!.args).toEqual({ code: "one-time-code-77", state });
      expect((await t.account.get({ harness: A })).signIn).toBe("done");
    }
  });

  test("a code Claude refuses fails the sign-in with Claude's words", async () => {
    const t = setup({ live: [liveSession("t1", A)] });
    const state = stateOf(await t.account.startSignIn({ harness: A }));
    await t.account.submitCode({ harness: A }, { code: "bad-code-0001", state });
    await settle();
    const r = await t.account.get({ harness: A });
    expect(r).toMatchObject({ signIn: "failed", signInError: "Token exchange failed (400): Bad Request" });
    expect(t.changed).toEqual([A]);
    expect(t.restarts).toEqual([]);
    // The child answers on, and no longer waits for a sign-in.
    expect(t.stale).toEqual([]);
    expect(t.refreshed).toEqual([]);
    expect(t.children[0]!.closed).toBe(false);
    expect(t.holds.at(-1)!.until).toBe(0);
  });

  test("a code with another state leaves the sign-in open, and the error does not repeat the code", async () => {
    const t = setup();
    const state = stateOf(await t.account.startSignIn({ harness: A }));
    const err = await refusal(t.account.submitCode({ harness: A }, { code: "one-time-code-77", state: "other-state-9" }), "ext-claude-failed");
    expect(err.message).not.toContain("one-time-code-77");
    expect(err.message).toContain("Invalid authorization code");
    expect((await t.account.get({ harness: A })).signIn).toBe("open");
    await t.account.submitCode({ harness: A }, { code: "one-time-code-77", state });
    await settle();
    expect((await t.account.get({ harness: A })).signIn).toBe("done");
  });

  test("an incomplete code, or one with no open sign-in, never reaches Claude", async () => {
    const t = setup();
    await refusal(t.account.submitCode({ harness: A }, { code: "abc#def" }), "not-found");
    await t.account.startSignIn({ harness: A });
    for (const request of [{ code: "" }, { code: "abc" }, { code: "#def" }, { code: "abc#" }, { code: "abc#def", state: "ghi" }, { code: 7 as unknown as string }]) {
      await refusal(t.account.submitCode({ harness: A }, request), "invalid");
    }
    await refusal(t.account.submitCode({ harness: B }, { code: "abc#def" }), "not-found");
    expect(t.children.flatMap((c) => c.ops())).not.toContain("login-code");
  });

  test("a second start replaces the first: its code and its end no longer count", async () => {
    const t = setup();
    const first = stateOf(await t.account.startSignIn({ harness: A }));
    const second = stateOf(await t.account.startSignIn({ harness: A }));
    await settle();
    expect(second).not.toBe(first);
    expect((await t.account.get({ harness: A })).signIn).toBe("open");
    // The end of the replaced one did not end the hold of the open one.
    expect(t.holds.every((h) => h.until > 0)).toBe(true);
    expect(t.changed).toEqual([]);
    await refusal(t.account.submitCode({ harness: A }, { code: "one-time-code-77", state: first }), "ext-claude-failed");
    await t.account.submitCode({ harness: A }, { code: "one-time-code-77", state: second });
    await settle();
    expect((await t.account.get({ harness: A })).signIn).toBe("done");
  });

  test("two starts at the same moment get the same addresses", async () => {
    const t = setup();
    const [one, two] = await Promise.all([t.account.startSignIn({ harness: A }), t.account.startSignIn({ harness: A })]);
    expect(one).toEqual(two);
    expect(t.children[0]!.ops().filter((op) => op === "login-start")).toHaveLength(1);
    // The next one starts over.
    expect(await t.account.startSignIn({ harness: A })).not.toEqual(one);
  });

  test("one that finishes while a second start is under way still marks the sessions", async () => {
    const t = setup({ live: [liveSession("t1", A)] });
    await t.account.startSignIn({ harness: A });
    const child = t.children[0]!;
    const gate = Promise.withResolvers<void>();
    child.gate = gate.promise;
    const second = t.account.startSignIn({ harness: A });
    await settle();
    child.finishInBrowser();
    await settle();
    gate.resolve();
    await second;
    await settle();
    expect(t.restarts).toEqual([{ taskId: "t1", reason: "signed-in" }]);
    expect(t.refreshed).toEqual([A]);
    // The account changed, so it is read from a new child; the one with the second sign-in stays for its code.
    const r = await t.account.get({ harness: A });
    expect(r).toMatchObject({ signIn: "open", account: { email: "new@example.invalid" } });
    expect(child.closed).toBe(false);
    // A third start runs in the new child and lets go of the old one.
    await t.account.startSignIn({ harness: A });
    expect(child.open.size).toBe(0);
    expect(t.children[1]!.open.size).toBe(1);
  });

  test("a server's sign-in open on the same child is left alone", async () => {
    const t = setup();
    await t.account.startSignIn({ harness: A });
    const child = t.children[0]!;
    t.deps.sessions.holdOpen(child, NOW + TEN_MINUTES, "server:docs");
    child.finishInBrowser();
    await settle();
    expect([...child.open]).toEqual(["server:docs"]);
    expect(child.closed).toBe(false);
    // The account is read from a new child meanwhile.
    expect(await t.account.get({ harness: A })).toMatchObject({ signIn: "done", account: { email: "new@example.invalid" } });
    expect(t.children).toHaveLength(2);
    t.deps.sessions.holdOpen(child, 0, "server:docs");
    expect(child.closed).toBe(true);
  });

  test("a read under way when the sign-in ends is not answered with the old account", async () => {
    const t = setup();
    await t.account.startSignIn({ harness: A });
    const child = t.children[0]!;
    const gate = Promise.withResolvers<void>();
    child.infoGate = gate.promise;
    const read = t.account.get({ harness: A });
    await settle();
    child.finishInBrowser();
    await settle();
    gate.resolve();
    expect(await read).toMatchObject({ signIn: "done", account: { email: "new@example.invalid" } });
  });

  test("while a start is under way the account says open, with no error of the sign-in before it", async () => {
    const t = setup();
    const state = stateOf(await t.account.startSignIn({ harness: A }));
    await t.account.submitCode({ harness: A }, { code: "bad-code-0001", state });
    await settle();
    expect(await t.account.get({ harness: A })).toMatchObject({ signIn: "failed", signInError: "Token exchange failed (400): Bad Request" });
    expect(t.account.signInOpen()).toBe(false);
    const child = t.children[0]!;
    const gate = Promise.withResolvers<void>();
    child.gate = gate.promise;
    const second = t.account.startSignIn({ harness: A });
    await settle();
    expect(t.account.signInOpen()).toBe(true);
    const during = await t.account.get({ harness: A });
    expect(during.signIn).toBe("open");
    expect(during.signInError).toBeUndefined();
    gate.resolve();
    await second;
    expect(t.account.signInOpen()).toBe(true);
    expect((await t.account.get({ harness: A })).signIn).toBe("open");
    child.finishInBrowser();
    await settle();
    expect((await t.account.get({ harness: A })).signIn).toBe("done");
    expect(t.account.signInOpen()).toBe(false);
  });

  test("a second start that fails leaves the first one open", async () => {
    const t = setup();
    await t.account.startSignIn({ harness: A });
    const child = t.children[0]!;
    child.fail.set("login-start", new ExtError("ext-claude-failed", "not now"));
    await refusal(t.account.startSignIn({ harness: A }), "ext-claude-failed");
    expect((await t.account.get({ harness: A })).signIn).toBe("open");
    child.finishInBrowser();
    await settle();
    expect((await t.account.get({ harness: A })).signIn).toBe("done");
  });

  test("a child that dies ends the sign-in as failed, and it can be started again", async () => {
    const t = setup();
    await t.account.startSignIn({ harness: A });
    t.children[0]!.die();
    await settle();
    expect(t.stale).toEqual([]);
    expect(t.refreshed).toEqual([]);
    expect(await t.account.get({ harness: A })).toMatchObject({ signIn: "failed", signInError: "The sign-in ended before it was finished. Start it again." });
    expect(t.changed).toEqual([A]);
    await refusal(t.account.submitCode({ harness: A }, { code: "abc#def" }), "not-found");
    await t.account.startSignIn({ harness: A });
    const r = await t.account.get({ harness: A });
    expect(r.signIn).toBe("open");
    expect(r.signInError).toBeUndefined();
  });

  test("after its time the sign-in fails and its child is retired, so it cannot finish unseen", async () => {
    const t = setup({ live: [liveSession("t1", A)] });
    await t.account.startSignIn({ harness: A });
    t.children[0]!.expire();
    await settle();
    expect(t.children[0]!.closed).toBe(true);
    expect(t.refreshed).toEqual([]);
    expect(t.restarts).toEqual([]);
    expect(await t.account.get({ harness: A })).toMatchObject({ signIn: "failed", signInError: "The sign-in was not finished in time. Start it again." });
  });

  test("an answer that is not a finished sign-in is a failure", async () => {
    const t = setup();
    const child = (await t.deps.sessions.accountChild(A)) as FakeChild;
    const call = child.call.bind(child);
    child.call = (async (op: ClaudeExtOp, args?: unknown, opts?: { timeoutMs?: number }) => (op === "login-wait" ? { done: false } : call(op, args, opts))) as typeof child.call;
    await t.account.startSignIn({ harness: A });
    await settle();
    expect((await t.account.get({ harness: A })).signIn).toBe("failed");
  });

  test("the outcome is forgotten after ten minutes", async () => {
    const t = setup();
    await t.account.startSignIn({ harness: A });
    t.children[0]!.refuse("no");
    await settle();
    t.clock.now += TEN_MINUTES - 1;
    expect((await t.account.get({ harness: A })).signIn).toBe("failed");
    t.clock.now += 1;
    const r = await t.account.get({ harness: A });
    expect(r.signIn).toBe("none");
    expect(r.signInError).toBeUndefined();
  });

  test("S12: removing the account ends its open sign-in: no open work, no hold, and nobody is told of its end", async () => {
    const s = setup({ live: [liveSession("t1", A)] });
    await s.account.startSignIn({ harness: A });
    await s.account.startSignIn({ harness: "other" });
    s.account.forgetHarness("other");
    expect(s.account.signInOpen()).toBe(true);
    s.account.forgetHarness(A);
    expect(s.account.signInOpen()).toBe(false);
    expect([s.children[0]!.open.size, s.children[1]!.open.size]).toEqual([0, 0]);
    // It is finished in the browser before its child is closed.
    s.children[0]!.finishInBrowser();
    await settle();
    expect([s.restarts, s.changed, s.refreshed, s.stale]).toEqual([[], [], [], []]);
    await refusal(s.account.submitCode({ harness: A }, { code: "code-0001#state-1" }), "not-found");
  });

  test("S12: a sign-in that was starting when its account was removed is not recorded, and holds nothing", async () => {
    const s = setup();
    const gate = Promise.withResolvers<void>();
    (await s.deps.sessions.accountChild(A) as FakeChild).gate = gate.promise;
    const start = s.account.startSignIn({ harness: A });
    await settle();
    s.account.forgetHarness(A);
    expect(s.account.signInOpen()).toBe(false);
    gate.resolve();
    await refusal(start, "not-found");
    expect([s.account.signInOpen(), s.holds]).toEqual([false, []]);
  });

  test("two accounts sign in side by side", async () => {
    const t = setup();
    await t.account.startSignIn({ harness: A });
    await t.account.startSignIn({ harness: B });
    t.children[1]!.finishInBrowser();
    await settle();
    expect((await t.account.get({ harness: A })).signIn).toBe("open");
    expect((await t.account.get({ harness: B })).signIn).toBe("done");
  });

  for (const code of ["ext-cli-too-old", "ext-signin-unsupported"] as const) {
    test(`a claude without the sign-in requests (${code}) offers a terminal`, async () => {
      const t = setup();
      const child = (await t.deps.sessions.accountChild(A)) as FakeChild;
      child.fail.set("login-start", new ExtError(code, "does not know it"));
      expect((await refusal(t.account.startSignIn({ harness: A }), "ext-signin-unsupported")).extra).toEqual({ terminal: true });
      expect((await t.account.get({ harness: A })).signIn).toBe("none");
      expect(t.holds).toEqual([]);

      child.fail.clear();
      const state = stateOf(await t.account.startSignIn({ harness: A }));
      child.fail.set("login-code", new ExtError(code, "does not know it"));
      expect((await refusal(t.account.submitCode({ harness: A }, { code: "abc", state }), "ext-signin-unsupported")).extra).toEqual({ terminal: true });
    });
  }

  test("a start with no address is refused", async () => {
    const t = setup();
    const child = (await t.deps.sessions.accountChild(A)) as FakeChild;
    child.call = (async () => ({ manualUrl: "javascript:alert(1)", automaticUrl: "https://login.invalid/auto" })) as typeof child.call;
    await refusal(t.account.startSignIn({ harness: A }), "ext-claude-failed");
    expect(t.holds).toEqual([]);
  });

  test("a failure while the end is recorded is reported, with no address in it", async () => {
    const t = setup();
    t.deps.notices.changed = () => {
      throw new Error("cannot notify about https://login.invalid/manual?state=state-1");
    };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await t.account.startSignIn({ harness: A });
      t.children[0]!.refuse("no");
      await settle();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]![0])).not.toContain("state-1");
      expect((await t.account.get({ harness: A })).signIn).toBe("failed");
    } finally {
      warn.mockRestore();
    }
  });
});
