/** The manager's window on the store. `bun test` has no DOM: a small stand-in for the page holds what `Dialog` asks of it. */
import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test, type Mock } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MANAGER_TABS, type ExtScope, type ManagerTab, type Overview, type ServersResponse, type StackReplacement } from "../../../shared/claude-ext.ts";
import type { Run, Task } from "../../../shared/types.ts";
import { api, ClaudeExtApiError, type HarnessesPayload } from "../../lib/api.ts";
import {
  __forTest,
  CLAUDE_EXT_POLL_MS,
  closeClaudeExt,
  getClaudeExtState,
  isClaudeExtDeclined,
  openClaudeExt,
  runClaudeExtAction,
  type ClaudeExtOpen,
} from "../../lib/claude-ext-store.ts";
import * as realFocusHome from "./focus-home.ts";
import { confirms, context, fakeConfirm, focus, mount, overview, response, row, textOf, until, type HostNode, type Screen } from "./servers-test-host.ts";

fakeConfirm();
// It watches a real page (`focus-home.test.ts`, and e2e); here only that it is put on the right element.
const focusHomeSnapshot = { ...realFocusHome };
let focusHome: HostNode | null = null;
void mock.module("./focus-home.ts", () => ({ ...focusHomeSnapshot, focusHomeRef: (n: HostNode | null) => void (focusHome = n ?? focusHome) }));
afterAll(() => void mock.module("./focus-home.ts", () => focusHomeSnapshot));
const { ClaudeExtDialog, ClaudeExtWindow, replacementsByAccount } = await import("./ClaudeExtDialog.tsx");

const T1: ExtScope = { task: "t1" };
const T2: ExtScope = { task: "t2" };
const ACCOUNT: ExtScope = { harness: "claude-work" };

/* ── The page ───────────────────────────────────────────────────────────── */

type Key = { key: string; shiftKey: boolean; defaultPrevented: boolean; preventDefault(): void };
let body: HostNode & { nodeType: 1; style: { overflow: string } };
let onKeys: Set<(e: Key) => void>;
let onVisibility: Set<() => void>;
let visibility: "visible" | "hidden";
const opener = { focus: () => void (focus.on = opener as never) };
const realDocument = Object.getOwnPropertyDescriptor(globalThis, "document");

function find(testId: string, within: HostNode = body): HostNode | null {
  if (within.props["data-testid"] === testId) return within;
  for (const c of within.children) {
    const found = "type" in c ? find(testId, c) : null;
    if (found) return found;
  }
  return null;
}
const get = (testId: string): HostNode => find(testId) ?? (() => { throw new Error(`no ${testId} in: ${textOf(body)}`); })();
const press = (node: HostNode): void => (node.props.onClick as (e: object) => void)({ preventDefault() {}, stopPropagation() {}, currentTarget: node });
const key = (name: string): void => {
  const e: Key = { key: name, shiftKey: false, defaultPrevented: false, preventDefault: () => void (e.defaultPrevented = true) };
  for (const fn of [...onKeys]) fn(e);
};

/* ── The core ───────────────────────────────────────────────────────────── */

let overviews: Record<string, Overview>;
let asked: ExtScope[];
let servers: (scope: ExtScope) => Promise<ServersResponse>;
let spies: Mock<(...args: never[]) => unknown>[];
let ticks: Map<number, () => void>;
let screen: Screen | null;

const serverOf = (scope: ExtScope): string => ("task" in scope ? `server-of-${scope.task}` : "server-of-the-account");
const open = async (): Promise<void> => void (screen = await mount(<ClaudeExtDialog />));
const listed = (scope: ExtScope): Promise<void> => until(`the list of ${JSON.stringify(scope)}`, () => textOf(body).includes(serverOf(scope)));

beforeEach(() => {
  __forTest.reset();
  confirms.asked.length = 0;
  focus.on = opener as never;
  onKeys = new Set();
  onVisibility = new Set();
  visibility = "visible";
  body = { type: "body", props: {}, children: [], nodeType: 1, style: { overflow: "" } };
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    writable: true,
    value: {
      body,
      get activeElement() { return focus.on; },
      contains: () => true,
      querySelector: () => null,
      get visibilityState() { return visibility; },
      addEventListener: (type: string, fn: (e: Key) => void) => void (type === "keydown" ? onKeys : onVisibility).add(fn),
      removeEventListener: (type: string, fn: (e: Key) => void) => void (type === "keydown" ? onKeys : onVisibility).delete(fn),
    },
  });

  overviews = { t1: overview(), t2: overview() };
  asked = [];
  servers = async (scope) => response([row(serverOf(scope), { actions: ["reconnect"] })], { context: context({ taskId: "task" in scope ? scope.task : null }) });
  ticks = new Map();
  const realSet = globalThis.setInterval;
  const realClear = globalThis.clearInterval;
  let id = 0;
  __forTest.setApi({ ...api, getClaudeExtOverview: async (taskId) => overviews[taskId]! });
  spies = [
    spyOn(api, "listClaudeExtServers").mockImplementation((scope) => { asked.push(scope); return servers(scope); }),
    spyOn(api, "listHarnesses").mockImplementation(async () => ({
      harnesses: [{ id: "claude-work", label: "Work" }, { id: "main", label: "Main" }],
      statuses: [{ harnessId: "claude-work", account: { email: "dev@example.invalid" } }],
      stacks: [{ id: "s", mirrorMode: "full", members: [{ harnessId: "main" }, { harnessId: "claude-work" }] }],
    }) as unknown as HarnessesPayload),
    spyOn(api, "getTask").mockImplementation(async (taskId) => ({ id: taskId, title: `Title of ${taskId}`, agent: "claude-work" }) as Task),
    spyOn(api, "listRuns").mockImplementation(async () => [] as Run[]),
    spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms: number) => {
      if (ms !== CLAUDE_EXT_POLL_MS) return realSet(fn, ms);
      ticks.set(++id, fn);
      return id;
    }) as never),
    spyOn(globalThis, "clearInterval").mockImplementation(((t: number) => void (ticks.delete(t) || realClear(t))) as never),
  ] as never;
});
afterEach(async () => {
  closeClaudeExt();
  await screen?.unmount();
  screen = null;
  for (const s of spies) s.mockRestore();
  __forTest.reset();
  if (realDocument) Object.defineProperty(globalThis, "document", realDocument);
  else delete (globalThis as { document?: unknown }).document;
});

/* ── The window ─────────────────────────────────────────────────────────── */

describe("opening", () => {
  test("nothing is drawn, polled or listened to while it is closed", async () => {
    await open();
    expect(body.children).toHaveLength(0);
    expect([ticks.size, onKeys.size, onVisibility.size, asked.length]).toEqual([0, 0, 0, 0]);
    // And the same window does open.
    openClaudeExt({ scope: T1 });
    await listed(T1);
    expect([ticks.size, onKeys.size, onVisibility.size]).toEqual([1, 1, 1]);
  });

  test("it has the width of Settings and one height whatever is in it, its name and description, and one tab per part of the manager", async () => {
    await open();
    openClaudeExt({ scope: T1 });
    await listed(T1);
    const dialog = body.children[0] as HostNode;
    const panel = dialog.children[0] as HostNode;
    for (const size of ["max-w-4xl", "h-[85vh]", "w-full"]) expect(String(panel.props.className).split(" ")).toContain(size);
    const described = JSON.stringify([dialog.props["aria-labelledby"], dialog.props["aria-describedby"]]);
    const header = get("claude-ext-scope");
    expect(described).toBe(JSON.stringify(header.children.map((c) => (c as HostNode).props.id)));
    expect(MANAGER_TABS.map((t) => get(`claude-ext-tab-${t}`).props["aria-selected"])).toEqual([true, false, false, false, false, false]);
    expect(textOf(header)).toContain("Title of t1on Work");
    expect(textOf(get("claude-ext-scope-email"))).toBe("(dev@example.invalid)");
    expect(textOf(get("claude-ext-scope-stack"))).toBe("Changes are made on Main and copied to the others.");
  });

  test("with a tab, a name and an intent: the tab is selected and asks, and nothing is done by itself", async () => {
    const reconnect = spyOn(api, "reconnectClaudeExtServer").mockImplementation(async () => ({}) as never);
    spies.push(reconnect as never);
    confirms.answer = false;
    await open();
    openClaudeExt({ scope: T1, tab: "servers", intent: "reconnect", focus: serverOf(T1) });
    await until("the question", () => confirms.asked.length > 0);
    confirms.answer = true;
    expect(confirms.asked.map((c) => c.title)).toEqual([`Reconnect “${serverOf(T1)}”?`]);
    expect(reconnect).not.toHaveBeenCalled();
    // Taken: it is not asked again when the list is read again.
    expect(getClaudeExtState().open).toEqual({ scope: T1, tab: "servers", intent: null });

    openClaudeExt({ scope: T1, tab: "hooks" });
    await until("the Hooks tab", () => find("claude-ext-hooks") !== null);
    expect(get("claude-ext-tab-hooks").props["aria-selected"]).toBe(true);
    expect(find("claude-ext-servers-row")).toBeNull();
  });
});

test("another scope replaces everything, and the intent it had not taken is dropped", async () => {
  await open();
  // Its list does not come, so the tab still holds the intent.
  let late = (_: ServersResponse): void => {};
  const first = servers;
  servers = (scope) => ("task" in scope && scope.task === "t1" ? new Promise((resolve) => void (late = resolve)) : first(scope));
  openClaudeExt({ scope: T1, intent: "reconnect", focus: serverOf(T2) });
  await until("the first scope", () => asked.length === 1 && find("claude-ext-scope-task") !== null);
  const home = focusHome;
  expect(home).not.toBeNull();

  openClaudeExt({ scope: T2 });
  await listed(T2);
  late(await first(T1));
  await until("the second title", () => find("claude-ext-scope-task") !== null && textOf(get("claude-ext-scope-task")) === "Title of t2");
  expect(textOf(body)).not.toContain(serverOf(T1));
  expect(confirms.asked).toEqual([]);
  // The element that keeps the focus stays; what was in it is gone.
  expect(focusHome).toBe(home);
  expect((home!.children[0] as HostNode).props.role).toBe("tabpanel");
  expect(home!.props.tabIndex).toBe(-1);

  openClaudeExt({ scope: ACCOUNT });
  await listed(ACCOUNT);
  expect(find("claude-ext-scope-task")).toBeNull();
  expect(textOf(get("claude-ext-scope-account"))).toBe("Work");
});

test("a form that is open stays with its scope: the same one keeps it, another one starts without it", async () => {
  await open();
  openClaudeExt({ scope: T1 });
  await listed(T1);
  press(get("claude-ext-servers-add-open"));
  await until("the form", () => find("claude-ext-servers-add-name") !== null);
  (get("claude-ext-servers-add-name").props.onChange as (e: object) => void)({ target: { value: "for-the-first-task" } });
  await until("the typed name", () => get("claude-ext-servers-add-name").props.value === "for-the-first-task");
  openClaudeExt({ scope: T1 });
  await screen!.render(<ClaudeExtDialog />);
  expect(get("claude-ext-servers-add-name").props.value).toBe("for-the-first-task");

  openClaudeExt({ scope: T2 });
  await listed(T2);
  expect(get("claude-ext-scope").props["data-scope"]).toBe("task:t2");
  expect(find("claude-ext-servers-add-name")).toBeNull();
});

test("picking a tab mounts it, and only it", async () => {
  await open();
  openClaudeExt({ scope: T1 });
  await listed(T1);
  press(get("claude-ext-tab-skills"));
  await until("the Skills tab", () => find("claude-ext-tab-skills")!.props["aria-selected"] === true && !textOf(body).includes(serverOf(T1)));
  expect(getClaudeExtState().open?.tab).toBe("skills");
});

describe("polling", () => {
  test("every tick reads the active tab, skips while a request is in flight, and ends with the window", async () => {
    await open();
    openClaudeExt({ scope: T1 });
    await listed(T1);
    const tick = (): void => [...ticks.values()].forEach((fn) => fn());
    const settled = asked.length;
    let answer = (): void => {};
    const list = await servers(T1);
    servers = () => new Promise((resolve) => void (answer = () => resolve(list)));
    tick();
    await until("the poll's read", () => asked.length === settled + 1);
    tick();
    tick();
    const free = answer;
    servers = async () => list;
    free();
    // The skipped ones are not made up for: the next tick's read is the very next.
    await screen!.render(<ClaudeExtDialog />);
    expect(asked).toHaveLength(settled + 1);
    tick();
    await until("the next poll's read", () => asked.length === settled + 2);

    closeClaudeExt();
    await until("the window to go", () => find("claude-ext-dialog") === null);
    expect([ticks.size, onKeys.size, onVisibility.size]).toEqual([0, 0, 0]);
  });

  test("nothing is read while the app cannot be seen, and the tab is read once when it can be again", async () => {
    await open();
    openClaudeExt({ scope: T1 });
    await listed(T1);
    const tick = (): void => [...ticks.values()].forEach((fn) => fn());
    const settled = asked.length;
    visibility = "hidden";
    onVisibility.forEach((fn) => fn());
    tick();
    tick();
    await screen!.render(<ClaudeExtDialog />);
    expect(asked).toHaveLength(settled);
    visibility = "visible";
    onVisibility.forEach((fn) => fn());
    await until("the read on coming back", () => asked.length === settled + 1);
    await screen!.render(<ClaudeExtDialog />);
    expect(asked).toHaveLength(settled + 1);
  });

  test("opened while the app cannot be seen, it reads what is shown and polls nothing until it can be", async () => {
    visibility = "hidden";
    await open();
    openClaudeExt({ scope: T1 });
    await listed(T1);
    const settled = asked.length;
    [...ticks.values()].forEach((fn) => fn());
    await screen!.render(<ClaudeExtDialog />);
    expect(asked).toHaveLength(settled);
  });
});

describe("what a change on a stack would replace", () => {
  const replaces: StackReplacement[] = [
    { harnessId: "h2", label: "Account B", kind: "rule", text: "Bash(rm:*)" },
    { harnessId: "h3", label: "Account C", kind: "skill", text: "release-notes" },
    { harnessId: "h2", label: "Account B", kind: "hook", text: "Stop: notify\u001b[31m" },
  ];
  /** A change the core answers with the question once, then with `ok`; what each sending carried. */
  function change(): { sends: number; done: Promise<unknown> } {
    const made = { sends: 0, done: Promise.resolve() as Promise<unknown> };
    made.done = runClaudeExtAction({
      scope: T1,
      key: "rule",
      run: async () => {
        if (made.sends++ > 0) return { ok: true };
        throw new ClaudeExtApiError("would replace", 409, { error: "would replace", code: "ext-stack-replaces", replaces, accept: "A1" });
      },
    }).catch((e: unknown) => e);
    return made;
  }
  const asked = (): Promise<void> => until("the question", () => find("claude-ext-replace-question") !== null);

  test("groups by account, in the order given", () => {
    expect(replacementsByAccount(replaces).map((g) => [g.label, g.items.map((r) => r.kind)])).toEqual([["Account B", ["rule", "hook"]], ["Account C", ["skill"]]]);
  });

  test("is asked above everything, names the accounts and each thing in plain words, and starts on Cancel", async () => {
    await open();
    openClaudeExt({ scope: T1 });
    await listed(T1);
    const made = change();
    await asked();
    // Over the manager: later in the page, with the keyboard.
    expect(find("claude-ext-replace-question", body.children[body.children.length - 1] as HostNode)).not.toBeNull();
    expect(find("claude-ext-dialog", body.children[0] as HostNode)).not.toBeNull();
    const text = textOf(get("claude-ext-replace-question"));
    expect(text).toContain("This also replaces settings on Account B and Account C");
    expect(text).toContain("Rule: Bash(rm:*)");
    expect(text).toContain("Skill: release-notes");
    // A control character the core passed on is shown, not obeyed.
    expect(text).not.toContain("\u001b");
    expect(focus.on).toBe(get("claude-ext-replace-cancel"));
    press(get("claude-ext-replace-accept"));
    expect(await made.done).toEqual({ ok: true });
    expect(made.sends).toBe(2);
    await until("the question to go", () => find("claude-ext-replace-question") === null);
  });

  test("each question that comes next starts on its own Cancel, also after the one before was accepted from its Replace", async () => {
    await open();
    const first = change();
    await asked();
    const second = change();
    await until("both waiting", () => getClaudeExtState().replace.length === 2);
    // The user went to "Replace and save" and pressed Enter there.
    const accept = get("claude-ext-replace-accept");
    focus.on = accept;
    press(accept);
    expect(await first.done).toEqual({ ok: true });
    expect(getClaudeExtState().replace).toHaveLength(1);
    // Every update the answer started is drawn.
    await screen!.render(<ClaudeExtDialog />);
    expect(find("claude-ext-replace-question")).not.toBeNull();
    // A second Enter must not accept a list nobody read.
    expect(focus.on).not.toBe(get("claude-ext-replace-accept"));
    expect(focus.on).toBe(get("claude-ext-replace-cancel"));
    press(get("claude-ext-replace-cancel"));
    expect(isClaudeExtDeclined(await second.done)).toBe(true);
  });

  test("Cancel, or Escape, changes nothing and ends the change as declined", async () => {
    await open();
    const escape = (): void => {
      // No popover is open in the question's panel.
      for (const overlay of body.children) Object.assign((overlay as HostNode).children[0]!, { querySelector: () => null });
      key("Escape");
    };
    for (const answer of [() => press(get("claude-ext-replace-cancel")), escape]) {
      const made = change();
      await asked();
      answer();
      expect(isClaudeExtDeclined(await made.done)).toBe(true);
      expect(made.sends).toBe(1);
      await until("the question to go", () => find("claude-ext-replace-question") === null);
    }
  });
});

describe("closing", () => {
  async function shown(): Promise<HostNode> {
    await open();
    openClaudeExt({ scope: T1 });
    await listed(T1);
    const panel = (body.children[0] as HostNode).children[0] as HostNode;
    expect(focus.on).toBe(panel);
    return Object.assign(panel, { querySelector: () => null as unknown });
  }

  test("Escape closes it only when no popover is open inside, and the focus goes back", async () => {
    const panel = await shown() as HostNode & { querySelector(s: string): unknown };
    const looked: string[] = [];
    panel.querySelector = (selector) => { looked.push(selector); return {}; };
    key("Escape");
    expect(looked).toEqual(["[data-popover-open]"]);
    expect(getClaudeExtState().open).not.toBeNull();
    panel.querySelector = () => null;
    key("Escape");
    await until("the window to go", () => find("claude-ext-dialog") === null);
    expect(getClaudeExtState().open).toBeNull();
    expect(focus.on as unknown).toBe(opener);
    expect(body.style.overflow).toBe("");
  });

  test("a click beside it does not throw a form away; the Close button closes it", async () => {
    await shown();
    press(body.children[0] as HostNode);
    expect(getClaudeExtState().open).not.toBeNull();
    press(get("claude-ext-close"));
    await until("the window to go", () => find("claude-ext-dialog") === null);
  });
});

describe("a session of an older build", () => {
  const window = (tab: ManagerTab, over: Partial<Overview>): string => {
    const at: ClaudeExtOpen = { scope: T1, tab, intent: null };
    __forTest.seed({ open: at, overviews: new Map([["t1", overview(over)]]) });
    __forTest.seedRead(T1, "servers", { data: response([row("docs", { actions: ["remove", "reconnect"] })]) });
    return renderToStaticMarkup(createElement(ClaudeExtWindow, { open: at, titleId: "ti", descriptionId: "de" }));
  };

  test("says to restart the session, once, on every tab its session answers for", () => {
    const tabs = MANAGER_TABS.filter((t) => t !== "account");
    expect(tabs).toHaveLength(5);
    for (const tab of tabs) {
      expect({ tab, told: window(tab, { supported: false }).match(/Restart session to manage/g)?.length }).toEqual({ tab, told: 1 });
      expect({ tab, told: window(tab, { supported: true }).includes("Restart session to manage") }).toEqual({ tab, told: false });
    }
    // The account's own helper session answers there.
    expect(window("account", { supported: false })).not.toContain("Restart session to manage");
  });

  test("and the servers have no actions then", () => {
    expect(window("servers", {})).toContain('data-testid="claude-ext-servers-remove"');
    expect(window("servers", { supported: false })).not.toContain('data-testid="claude-ext-servers-remove"');
  });
});
