/** The heading of the manager's window: which account it names, the stack line, and what it reads, when and in what order. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ExtScope, Overview } from "../../../shared/claude-ext.ts";
import type { Run, Task } from "../../../shared/types.ts";
import { api, type HarnessesPayload } from "../../lib/api.ts";
import { __forTest, publishClaudeExtChanged } from "../../lib/claude-ext-store.ts";
import { answeringAccount, describeAccount, ScopeHeader, ScopeHeaderView, stackLine, type ScopeInfo } from "./ScopeHeader.tsx";
import { mount, overview, textOf, until, type Screen } from "./servers-test-host.ts";

const TASK: ExtScope = { task: "t1" };
const ACCOUNT: ExtScope = { harness: "second" };

const harnesses = (mirrorMode: "full" | "safe" | null = null, members = ["first", "second"]): HarnessesPayload => ({
  harnesses: ["first", "second", "other"].map((id) => ({ id, label: `Label ${id}` })),
  statuses: [{ harnessId: "second", account: { email: "second@example.invalid" } }, { harnessId: "other", account: null }],
  ...(mirrorMode ? { stacks: [{ id: "s", mirrorMode, members: members.map((harnessId) => ({ harnessId })) }] } : {}),
}) as unknown as HarnessesPayload;

describe("which account", () => {
  test("its label and address, and the stack's first account, whichever member it is", () => {
    expect(describeAccount("second", harnesses())).toEqual({ label: "Label second", email: "second@example.invalid", stack: null });
    for (const id of ["first", "second"]) expect(describeAccount(id, harnesses("full")).stack).toEqual({ firstLabel: "Label first", copiesSettings: true });
    expect(describeAccount("second", harnesses("safe")).stack?.copiesSettings).toBe(false);
  });

  test("no stack for an account of none, and for one alone in its stack", () => {
    expect(describeAccount("other", harnesses("full")).stack).toBeNull();
    expect(describeAccount("second", harnesses("full", ["second"])).stack).toBeNull();
  });

  test("a task that was moved has two: its live session's and the one it starts on next", () => {
    const moved: ScopeInfo = { task: { title: "T", agent: "second" }, lastRun: "first", failed: [] };
    expect(answeringAccount(TASK, moved, overview({ session: "live" }))).toBe("first");
    expect(answeringAccount(TASK, moved, overview({ session: "none" }))).toBe("second");
    expect(answeringAccount(TASK, moved, null)).toBeNull();
    for (const lastRun of ["second", null]) expect(answeringAccount(TASK, { ...moved, lastRun }, null)).toBe("second");
    // The runs were not read: it may be another one.
    expect(answeringAccount(TASK, { task: moved.task, failed: [] }, overview())).toBeNull();
  });
});

test("the stack line says what is not copied", () => {
  expect(stackLine({ firstLabel: "Work", copiesSettings: true })).toBe("Changes are made on Work and copied to the others.");
  expect(stackLine({ firstLabel: "Wo\u202Erk", copiesSettings: false })).toBe("Changes are made on Wo\\u202erk and copied to the others, except permission rules, folders and hooks.");
});

describe("what is drawn", () => {
  const task = { title: "Fix the cart", agent: "second" };
  const words = (scope: ExtScope, info: Partial<ScopeInfo>): string =>
    renderToStaticMarkup(<ScopeHeaderView scope={scope} overview={null} titleId="ti" descriptionId="de" info={{ failed: [], ...info }} />)
      .replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").replace("Claude Code extensions", "").trim();

  test("a task and an account, read in full", () => {
    expect(words(TASK, { task, lastRun: null, accounts: harnesses("full") })).toBe("Fix the cart on Label second (second@example.invalid) Changes are made on Label first and copied to the others.");
    expect(words({ harness: "other" }, { accounts: harnesses() })).toBe("Label other");
  });

  test("what is still missing is loading; what could not be read is not", () => {
    expect(words(TASK, {})).toBe("Loading…");
    expect(words(TASK, { task, lastRun: null })).toBe("Fix the cart Loading…");
    expect(words(ACCOUNT, {})).toBe("Loading…");
    expect(words(ACCOUNT, { failed: ["accounts"] })).toBe("second");
    expect(words(TASK, { task, lastRun: null, failed: ["accounts"] })).toBe("Fix the cart on second");
    expect(words(TASK, { lastRun: null, accounts: harnesses(), failed: ["task"] })).toBe("This task");
    expect(words(TASK, { task, accounts: harnesses(), failed: ["lastRun"] })).toBe("Fix the cart");
  });
});

describe("reading", () => {
  type Name = "task" | "runs" | "harnesses";
  interface Sent { name: Name; resolve(value: unknown): void; reject(e: Error): void }
  /** Every request, in the order it was sent, and the ones without an answer yet. */
  let sent: Name[];
  let open: Sent[];
  let most: number;
  let spies: { mockRestore(): void }[];
  let s: Screen;

  const answerTo = (name: Name) => () => new Promise<never>((resolve, reject) => {
    const mine: Sent = {
      name,
      resolve: (value) => { open.splice(open.indexOf(mine), 1); resolve(value as never); },
      reject: (e) => { open.splice(open.indexOf(mine), 1); reject(e); },
    };
    sent.push(name);
    open.push(mine);
    most = Math.max(most, open.length);
  });
  const header = (scope: ExtScope, over: Overview | null) => <ScopeHeader scope={scope} overview={over} titleId="ti" descriptionId="de" />;
  const changed = (): void => publishClaudeExtChanged({ type: "claude_ext_changed", harnessId: "second" });
  const answer = async (name: Name, value: unknown): Promise<void> => {
    await until(`a request for ${name}`, () => open.some((r) => r.name === name));
    const request = open.find((r) => r.name === name)!;
    if (value instanceof Error) request.reject(value);
    else request.resolve(value);
  };
  const task = (agent: string): Task => ({ id: "t1", title: "Fix the cart", agent }) as Task;
  const ran = (...agents: string[]): Run[] => agents.map((agent) => ({ agent }) as Run);
  const shown = (testId: string): string | null => (s.has(testId) ? textOf(s.get(testId)) : null);
  /** Whatever the last answer set off was sent by then. */
  const settled = (over: Overview | null, scope: ExtScope = TASK): Promise<void> => s.render(header(scope, over));

  beforeEach(() => {
    __forTest.reset();
    sent = [];
    open = [];
    most = 0;
    spies = [
      spyOn(api, "getTask").mockImplementation(answerTo("task")),
      spyOn(api, "listRuns").mockImplementation(answerTo("runs")),
      spyOn(api, "listHarnesses").mockImplementation(answerTo("harnesses")),
    ];
  });
  afterEach(async () => {
    await s.unmount();
    for (const spy of spies) spy.mockRestore();
    __forTest.reset();
  });

  test("one request at a time, the title before the slow one, and a change reads who answers and the accounts", async () => {
    const live = overview({ session: "live" });
    s = await mount(header(TASK, null));
    await answer("task", task("second"));
    await until("the title", () => shown("claude-ext-scope-task") === "Fix the cart");
    expect(sent).toEqual(["task", "runs"]);
    await answer("runs", ran("second"));
    await until("the accounts to be asked for", () => sent.length === 3);
    // The accounts are still on their way.
    expect([shown("claude-ext-scope-task"), shown("claude-ext-scope-account"), s.has("claude-ext-scope-loading")]).toEqual(["Fix the cart", null, true]);
    // Two changes meanwhile ask for one more read of them. The first overview is no change of the session.
    changed();
    changed();
    await settled(live);
    expect(open.map((r) => r.name)).toEqual(["harnesses"]);
    await answer("harnesses", harnesses());
    await until("the account", () => shown("claude-ext-scope-account") === "on Label second");
    // A stack moved the live session to its other account, between two overviews.
    await answer("runs", ran("other"));
    await until("the other account", () => shown("claude-ext-scope-account") === "on Label other");
    await answer("harnesses", { ...harnesses(), statuses: [{ harnessId: "other", account: { email: "new@example.invalid" } }] });
    await until("the new address", () => shown("claude-ext-scope-email") === "(new@example.invalid)");
    await settled(live);
    expect(sent).toEqual(["task", "runs", "harnesses", "runs", "harnesses"]);
    expect(most).toBe(1);
  });

  test("a session that ended or started reads which account the task is on, and not the accounts", async () => {
    s = await mount(header(TASK, overview({ session: "live" })));
    await answer("task", task("second"));
    await answer("runs", ran("second"));
    await answer("harnesses", harnesses());
    await until("the account", () => shown("claude-ext-scope-account") === "on Label second");
    sent.length = 0;
    await s.render(header(TASK, overview({ session: "none" })));
    await answer("task", task("other"));
    await answer("runs", ran("second"));
    await until("the other account", () => shown("claude-ext-scope-account") === "on Label other");
    await settled(overview({ session: "none" }));
    expect(sent).toEqual(["task", "runs"]);
    expect(most).toBe(1);
  });

  test("a part that fails keeps what was read, and is tried again with the next change", async () => {
    s = await mount(header(TASK, null));
    await answer("task", new Error("no answer"));
    await answer("runs", ran());
    await answer("harnesses", harnesses());
    await until("the fallback", () => shown("claude-ext-scope-task") === "This task" && !s.has("claude-ext-scope-loading"));
    await settled(null);
    expect(sent).toEqual(["task", "runs", "harnesses"]);
    changed();
    await answer("task", task("second"));
    await answer("runs", ran());
    await answer("harnesses", new Error("no answer"));
    await until("the account", () => shown("claude-ext-scope-account") === "on Label second");
    expect(shown("claude-ext-scope-task")).toBe("Fix the cart");
    expect(sent.slice(3)).toEqual(["task", "runs", "harnesses"]);
  });

  test("an account asks for no task", async () => {
    s = await mount(header(ACCOUNT, null));
    await answer("harnesses", harnesses());
    await until("the account", () => shown("claude-ext-scope-account") === "Label second");
    await settled(null, ACCOUNT);
    expect(sent).toEqual(["harnesses"]);
  });
});
