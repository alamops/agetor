// What a press of Enter, or a saved message, does with a manager command in the real run panel: what is sent, what stays in the
// box, what opens and what is said. The decision alone is `RunPanel.claude-ext.test.tsx`'s. `bun test` has no DOM: the panel is
// mounted on the bare host of `servers-test-host.ts`, what it asks of a page is answered here with nothing, and every call of the
// API but the few a test answers stays open.
import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test";
import { createPortal } from "react-dom";
import type { AvailableCommand, BacklogMessage, Harness, Run, Task } from "../../../shared/types.ts";
import { api } from "../../lib/api.ts";
import { __forTest, closeClaudeExt, getClaudeExtState, publishClaudeExtChanged } from "../../lib/claude-ext-store.ts";
import { fakeToasts, focus, mount, response, row, textOf, toasts, until, type HostNode, type Screen } from "../claude-ext/servers-test-host.ts";
import { ConfirmProvider } from "../ui/confirm.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { PromptComposer } from "./PromptComposer.tsx";
import { LISTS_UNREAD_HINT, LOOKING_UP_HINT, MANAGER_SLASH_READ_LIMIT_MS, NOT_DONE_HINT, RunPanel } from "./RunPanel.tsx";

const DRIVE = "/mcp reconnect claude.ai Example Drive";
const OWN: AvailableCommand = { name: "/permissions", description: "Mine", source: "project", kind: "command" };
const task = {
  id: "t1", title: "Fix it", prompt: "p", column: "review", agent: "claude-code", workdir: "/repos/shop", isolation: "none", createdAt: 1, updatedAt: 1, runId: "r1", backlog: [], references: [], plans: [], draft: null, openTerminalCount: 0, pendingInteractionCount: 0,
} as unknown as Task;
const run = { id: "r1", taskId: "t1", agent: "claude-code", status: "succeeded", startedAt: 1, endedAt: 2 } as unknown as Run;
const harnesses = [{ id: "claude-code", kind: "claude-code", label: "Claude Code", enabled: true }] as unknown as Harness[];
const saved = (text: string): BacklogMessage => ({ id: "m1", text, references: [], createdAt: 1 }) as unknown as BacklogMessage;
const pending = <T,>(): Promise<T> => new Promise<T>(() => {});

type Call = { name: string; args: unknown[] };
let calls: Call[];
let answers: Partial<Record<keyof typeof api, (...args: never[]) => unknown>>;
let spies: Mock<(...args: never[]) => unknown>[];
let screen: Screen | null;
let body: HostNode;
let noToasts: () => void;
let restore: (() => void)[];
/** The timers of `MANAGER_SLASH_READ_LIMIT_MS` that were started and not cleared: a test ends the wait by hand. */
let limits: Map<number, () => void>;

/** What the panel asks of an element, which the bare host has none of. Answered for host nodes alone, and for this file's time. */
const ELEMENT: Record<string, unknown> = {
  addEventListener() {}, removeEventListener() {}, scrollTo() {}, querySelector: () => null, querySelectorAll: () => [],
  hasAttribute: () => false, getAttribute: () => null, setAttribute() {}, matches: () => false,
  getBoundingClientRect: () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }), setSelectionRange() {},
  scrollTop: 0, scrollHeight: 0, clientHeight: 0, offsetHeight: 0, style: {}, dataset: {}, parentElement: null,
  get ownerDocument() { return document; },
  contains(this: HostNode, other: unknown) {
    let found = false;
    walk(this, (n) => void (found ||= n === other));
    return found;
  },
};
const global = (name: string, value: unknown): void => {
  const was = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  restore.push(() => (was ? Object.defineProperty(globalThis, name, was) : delete (globalThis as Record<string, unknown>)[name]));
};

beforeEach(async () => {
  __forTest.reset();
  restore = [];
  calls = [];
  limits = new Map();
  for (const name of Object.keys(ELEMENT)) {
    const was = Object.getOwnPropertyDescriptor(Object.prototype, name);
    Object.defineProperty(Object.prototype, name, {
      configurable: true,
      get(this: object) {
        return Object.hasOwn(this, "props") && Object.hasOwn(this, "children") ? ELEMENT[name] : undefined;
      },
      set(this: object, v: unknown) {
        Object.defineProperty(this, name, { configurable: true, enumerable: true, writable: true, value: v });
      },
    });
    restore.push(() => (was ? Object.defineProperty(Object.prototype, name, was) : delete (Object.prototype as Record<string, unknown>)[name]));
  }
  const page = { addEventListener() {}, removeEventListener() {} };
  const style = { setProperty() {}, removeProperty() {}, overflow: "" };
  body = { type: "body", props: {}, children: [], nodeType: 1, style } as unknown as HostNode;
  global("document", {
    ...page, body, documentElement: { style }, hidden: false, visibilityState: "visible", activeElement: null, querySelector: () => null, querySelectorAll: () => [], contains: () => true, getSelection: () => null,
  });
  global("window", { ...page, innerWidth: 1400, innerHeight: 900, matchMedia: () => ({ matches: false, ...page }), setTimeout, clearTimeout, getSelection: () => null, localStorage: undefined });
  global("getComputedStyle", () => new Proxy({}, { get: () => "" }));
  global("requestAnimationFrame", (fn: () => void) => setTimeout(fn, 0));
  global("cancelAnimationFrame", (t: ReturnType<typeof setTimeout>) => clearTimeout(t));
  for (const observer of ["ResizeObserver", "MutationObserver", "IntersectionObserver"]) {
    global(observer, class { observe() {} disconnect() {} unobserve() {} });
  }
  answers = {
    subscribeTask: () => () => {},
    listRuns: async () => [run],
    getTask: async () => task,
    listAgentCapabilities: async () => ({ commands: [], extensions: [] }),
    listClaudeExtServers: async () => response([row("docs")]),
    sendRunInput: async () => ({ delivered: true }),
    clearTaskDraft: async () => task,
    deleteBacklogItem: async () => ({ ...task, backlog: [] }),
  };
  spies = [];
  for (const name of Object.keys(api) as (keyof typeof api)[]) {
    if (typeof api[name] !== "function") continue;
    spies.push(spyOn(api, name as "getTask").mockImplementation(((...args: never[]) => {
      calls.push({ name, args });
      return answers[name]?.(...args) ?? pending();
    }) as never) as never);
  }
  __forTest.setApi(api);
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  let id = -1;
  spies.push(
    spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
      if (ms !== MANAGER_SLASH_READ_LIMIT_MS) return (realSet as (...a: unknown[]) => unknown)(fn, ms, ...rest);
      limits.set(--id, fn);
      return id;
    }) as never) as never,
    spyOn(globalThis, "clearTimeout").mockImplementation(((t: number) => void (limits.delete(t) || realClear(t))) as never) as never,
  );
  noToasts = fakeToasts();
});
afterEach(async () => {
  await screen?.unmount();
  screen = null;
  focus.on = null;
  noToasts();
  for (const s of spies) s.mockRestore();
  for (const r of restore.reverse()) r();
  __forTest.reset();
});

const noop = (): void => {};
const walk = (n: HostNode, see: (n: HostNode) => void): void => {
  see(n);
  for (const c of n.children) if ("type" in c) walk(c, see);
};
const all = (matches: (n: HostNode) => boolean): HostNode[] => {
  const found: HostNode[] = [];
  walk(body, (n) => void (matches(n) && found.push(n)));
  return found;
};
const byLabel = (label: string): HostNode | undefined => all((n) => n.type === "button" && n.props["aria-label"] === label)[0];
const box = (): HostNode => all((n) => n.props["data-testid"] === "send-textarea")[0]!;
const sent = (): string[] => calls.filter((c) => c.name === "sendRunInput").map((c) => c.args[1] as string);
const called = (name: string): number => calls.filter((c) => c.name === name).length;
const told = (): string[] => toasts.map((t) => `${t.kind}: ${t.title}`);

/** The panel on a task, or closed. One panel serves every task: the page only changes what it is given. */
const panelOn = (shown: Partial<Task> | null) => createPortal(
  <ConfirmProvider>
    <RunPanel
      {...({
        task: shown && { ...task, ...shown }, stickyUserMessages: false, agents: [], harnesses, profiles: [], agentModels: {}, harnessModels: {}, homeDir: "/home/dev",
        onOpenSettingsHarnesses: noop, onOpenSettingsAgents: noop, onRunTask: noop, onRefreshModels: noop, onTaskFieldsChanged: noop, onClose: noop, onShowDiff: noop,
        onArchive: noop, onUnarchive: noop, onOpenPullRequest: noop, onViewPullRequest: noop, onViewIssue: noop,
      } as never as Parameters<typeof RunPanel>[0])}
    />
  </ConfirmProvider>,
  body as never,
);
/** What the core has is what the page was given. */
const served = (shown: Partial<Task> | null): void => void (answers.getTask = async () => ({ ...task, ...shown }));
async function show(shown: Partial<Task> | null): Promise<void> {
  served(shown);
  await screen!.render(<>{panelOn(shown)}</>);
}
async function open(over: Partial<Task> = {}): Promise<void> {
  served(over);
  screen = await mount(<>{panelOn(over)}</>);
  await until("the task's run is read", () => calls.some((c) => c.name === "listRuns") && box() !== undefined);
}
async function type(text: string): Promise<void> {
  // A controlled field holds what it was drawn with.
  Object.defineProperty(box(), "value", { configurable: true, get(this: HostNode) { return this.props.value; } });
  (box().props.onChange as (e: object) => void)({ target: { value: text, selectionStart: text.length }, currentTarget: { value: text } });
  await until("the text is in the box", () => box().props.value === text);
}
/** Types a message and presses Enter once it can be sent. */
async function enter(text: string): Promise<void> {
  await type(text);
  await until("the message can be sent", () => byLabel("Send")?.props.disabled === false);
  (box().props.onKeyDown as (e: object) => void)({ key: "Enter", shiftKey: false, metaKey: false, ctrlKey: false, nativeEvent: {}, defaultPrevented: false, preventDefault: noop, stopPropagation: noop, currentTarget: box(), target: box() });
}
const pressSaved = (label: string): void => (byLabel(label)!.props.onClick as (e: object) => void)({ preventDefault: noop });
/** Ends the wait for the lists that were read for a press, when both are under way. */
async function timeIsUp(reads: number): Promise<void> {
  await until("the lists are waited for", () => limits.size === reads);
  for (const [id, end] of [...limits]) {
    limits.delete(id);
    end();
  }
}
/** A read that never answers, and ends only when it is told to. */
const hangs = (signals: (AbortSignal | undefined)[]) => ((...args: never[]) => {
  const signal = (args[args.length - 1] as { signal?: AbortSignal } | undefined)?.signal;
  signals.push(signal);
  return pending();
});

describe("a connector's name of several words, when the task's server list does not come in time", () => {
  const TARGET = { tab: "servers", focus: "claude.ai Example Drive", kind: "reconnect" };
  const opened = (): unknown => {
    const now = getClaudeExtState().open;
    return now && { tab: now.tab, focus: now.intent?.focus, kind: now.intent?.kind };
  };

  test("typed: the manager opens at it, nothing is sent, the text stays with what to do, and the read is ended", async () => {
    const signals: (AbortSignal | undefined)[] = [];
    answers.listClaudeExtServers = hangs(signals);
    await open();
    await enter(DRIVE);
    await timeIsUp(1);
    await until("the manager opens", () => getClaudeExtState().open !== null || sent().length > 0);
    expect(sent()).toEqual([]);
    expect(opened()).toEqual(TARGET);
    expect(box().props.value).toBe(DRIVE);
    expect(called("clearTaskDraft")).toBe(0);
    expect(textOf(body)).toContain(LISTS_UNREAD_HINT);
    // The connection is given back.
    expect(signals.map((s) => s?.aborted)).toEqual([true]);
  });

  test("saved: the manager opens, nothing is sent, and the message stays saved", async () => {
    answers.listClaudeExtServers = hangs([]);
    await open({ backlog: [saved(DRIVE)] });
    await until("the saved message can be pressed", () => byLabel("Open the extensions manager")?.props.disabled === false);
    pressSaved("Open the extensions manager");
    await timeIsUp(1);
    await until("the manager opens", () => getClaudeExtState().open !== null || sent().length > 0);
    expect(sent()).toEqual([]);
    expect(opened()).toEqual(TARGET);
    expect(called("deleteBacklogItem")).toBe(0);
    expect(byLabel("Open the extensions manager")).toBeDefined();
    expect(textOf(body)).toContain(LISTS_UNREAD_HINT);
  });

  test("a list of a session without MCP servers names no connector, so it counts as one that did not come", async () => {
    for (const strict of ["unreadable", "claude-too-old", "error"] as const) {
      answers.listClaudeExtServers = async () => response([], { strict });
      await open();
      await enter(DRIVE);
      await until("the manager opens", () => getClaudeExtState().open !== null || sent().length > 0);
      expect(sent(), strict).toEqual([]);
      expect(opened()).toEqual(TARGET);
      expect(box().props.value).toBe(DRIVE);
      expect(textOf(body)).toContain(LISTS_UNREAD_HINT);
      closeClaudeExt();
      await screen!.unmount();
      screen = null;
    }
  });

  test("a list that comes decides as before: a connector it has opens the manager and empties the box, a sentence is sent", async () => {
    answers.listClaudeExtServers = async () => response([row("claude.ai Example Drive")]);
    await open();
    await enter(DRIVE);
    await until("the manager opens", () => getClaudeExtState().open !== null);
    await until("the box is emptied", () => box().props.value === "");
    expect(opened()).toEqual(TARGET);
    expect(sent()).toEqual([]);
    await enter("/mcp reconnect claude.ai keeps failing");
    await until("the sentence is sent", () => sent().length === 1);
    expect(sent()).toEqual(["/mcp reconnect claude.ai keeps failing"]);
    expect(limits.size).toBe(0);
  });
});

describe("the server names the saved messages are shown with", () => {
  const SENTENCE = "/mcp reconnect claude.ai keeps failing";
  const manages = (): boolean => byLabel("Open the extensions manager") !== undefined;
  const settled = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(r));
  };

  test("a list read for one task that comes after a switch does not take the place of the other task's", async () => {
    const lists = new Map<string, (names: string[]) => void>();
    answers.listClaudeExtServers = ((scope: { task: string }) =>
      new Promise((r) => lists.set(scope.task, (names) => r(response(names.map((n) => row(n))))))) as never;
    await open();
    await enter(SENTENCE);
    await until("the first task's list is read", () => lists.has("t1"));
    await show({ id: "t2", title: "Other", runId: "r2", backlog: [saved(DRIVE)] });
    // Any name may be a connector's until this task's list was read.
    await until("the other task is shown", manages);
    await enter(SENTENCE);
    await until("the other task's list is read", () => lists.has("t2"));
    lists.get("t2")!(["docs"]);
    await until("its names are known", () => !manages());
    lists.get("t1")!(["claude.ai Example Drive"]);
    await settled();
    expect(manages()).toBe(false);
  });

  test("are not used any more once the extensions changed: a connector added since may be meant", async () => {
    await open({ backlog: [saved(DRIVE)] });
    await enter(SENTENCE);
    await until("the names are known", () => !manages());
    publishClaudeExtChanged({ type: "claude_ext_changed", harnessId: "claude-code", taskId: "t1" });
    await settled();
    expect(manages()).toBe(true);
  });
});

describe("a manager command when the task's own commands do not come in time", () => {
  // The message may be one of them: the manager opens, as for any manager command, and the message is not used up.
  test("typed or saved: the manager opens, nothing is sent, and the message stays", async () => {
    answers.listAgentCapabilities = () => pending();
    await open({ backlog: [saved("/permissions")] });
    await enter("/permissions");
    await timeIsUp(1);
    await until("the manager opens", () => getClaudeExtState().open !== null || sent().length > 0);
    expect(getClaudeExtState().open?.tab).toBe("permissions");
    expect(box().props.value).toBe("/permissions");
    closeClaudeExt();
    await until("the saved message can be pressed", () => byLabel("Open the extensions manager")?.props.disabled === false);
    pressSaved("Open the extensions manager");
    await timeIsUp(1);
    await until("the manager opens again", () => getClaudeExtState().open !== null || sent().length > 0);
    expect(sent()).toEqual([]);
    expect(called("deleteBacklogItem")).toBe(0);
    expect(textOf(body)).toContain(LISTS_UNREAD_HINT);
    // Both reads made for a press gave their connection back; the ones for the `/` list have no limit.
    const signals = calls.filter((c) => c.name === "listAgentCapabilities").flatMap((c) => (c.args[0] as { signal?: AbortSignal }).signal ?? []);
    expect(signals.map((s) => s.aborted)).toEqual([true, true]);
  });
});

describe("a task with several repositories, when the commands of one cannot be read", () => {
  const repo = (p: string) => ({ path: p, name: p.slice(1), slug: p.slice(1), branch: "b", branchSource: "new", baseRef: null, worktreePath: p, checkoutBranch: null });
  const multi = { multiRepo: true, isolation: "worktree", worktreePath: "/ws", repositories: [repo("/one"), repo("/two")] } as unknown as Partial<Task>;
  const oneFails = (commands: AvailableCommand[]): void => {
    answers.listAgentCapabilities = (async ({ workdir }: { workdir: string }) => {
      if (workdir.includes("two")) throw new Error("500");
      return { commands, extensions: [] };
    }) as never;
  };

  test("the command may be that one's own: the manager opens, nothing is sent, and the message stays", async () => {
    oneFails([]);
    await open({ ...multi, backlog: [saved("/permissions")] });
    await enter("/permissions");
    await until("the manager opens", () => getClaudeExtState().open !== null || sent().length > 0);
    expect(getClaudeExtState().open?.tab).toBe("permissions");
    expect(box().props.value).toBe("/permissions");
    expect(textOf(body)).toContain(LISTS_UNREAD_HINT);
    closeClaudeExt();
    await until("the saved message can be pressed", () => byLabel("Open the extensions manager")?.props.disabled === false);
    pressSaved("Open the extensions manager");
    await until("the manager opens again", () => getClaudeExtState().open !== null || sent().length > 0);
    expect(sent()).toEqual([]);
    expect(called("deleteBacklogItem")).toBe(0);
  });

  test("a command found in a list that came is sent", async () => {
    oneFails([OWN]);
    await open(multi);
    await enter("/permissions");
    await until("it is sent", () => sent().length === 1 || getClaudeExtState().open !== null);
    expect(sent()).toEqual(["/permissions"]);
  });
});

describe("a command of the task's own that runs instead of the manager", () => {
  const NOTE = "info: Runs this repository's /permissions command, not Agetor's rules screen.";
  beforeEach(() => {
    answers.listAgentCapabilities = async () => ({ commands: [OWN], extensions: [] });
  });

  test("typed: it is sent at Enter, and the box says whose command runs", async () => {
    await open();
    await enter("/permissions");
    await until("it is sent", () => sent().length === 1);
    expect(sent()).toEqual(["/permissions"]);
    expect(told()).toEqual([NOTE]);
    expect(getClaudeExtState().open).toBeNull();
  });

  test("saved: it is sent and used up, and the box says whose command runs", async () => {
    await open({ backlog: [saved("/permissions")] });
    await until("the saved message can be sent", () => byLabel("Send now")?.props.disabled === false);
    pressSaved("Send now");
    await until("it is used up", () => called("deleteBacklogItem") === 1);
    expect(sent()).toEqual(["/permissions"]);
    expect(told()).toEqual([NOTE]);
    expect(getClaudeExtState().open).toBeNull();
  });

  test("a message that is no manager command says nothing", async () => {
    await open();
    await enter("fix the build");
    await until("it is sent", () => sent().length === 1);
    expect(told()).toEqual([]);
  });
});

/*
 * Where what was found lands. A press of Enter, or of a saved message, only acts on what was pressed:
 *
 *   what happened while the lists were read | typed                                  | saved
 *   nothing                                 | the manager, or the message is sent    | the same, and it is used up
 *   the text changed                        | nothing, said                          | nothing, said
 *   a file was attached                     | nothing, said: text and file stay      | nothing, said
 *   another task is shown                   | nothing, in neither task               | nothing, in neither task
 *   away and back                           | acts; button and hint waited meanwhile | the same
 *   the panel was closed                    | nothing                                | nothing
 *   the message went meanwhile              | nothing                                | nothing
 */
describe("a press that waits for the lists acts on what was pressed, or not at all", () => {
  const FILE = { path: "/tmp/shot.png", isDirectory: false };
  const OTHER = { id: "t2", title: "Other", runId: "r2", draft: { text: "the other draft", references: [] } } as unknown as Partial<Task>;
  let land: (commands: AvailableCommand[]) => Promise<void>;

  beforeEach(() => {
    const waiting: ((a: unknown) => void)[] = [];
    // The list read for a press carries a signal; the one for the `/` list does not.
    answers.listAgentCapabilities = ((o: { signal?: AbortSignal }) =>
      o.signal ? new Promise((r) => waiting.push(r)) : Promise.resolve({ commands: [], extensions: [] })) as never;
    answers.addBacklogItem = async () => task;
    land = async (commands) => {
      await until("the lists are read for the press", () => waiting.length > 0);
      for (const answer of waiting.splice(0)) answer({ commands, extensions: [] });
      await settle();
    };
  });
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(r));
  };
  const waits = () => ({ send: byLabel("Send")?.props.disabled === true, said: textOf(body).includes(LOOKING_UP_HINT) });
  const nothing = { opened: null, sent: [] as string[], draftCleared: 0, usedUp: 0 };
  const did = () => ({
    opened: getClaudeExtState().open?.tab ?? null,
    sent: sent(),
    draftCleared: called("clearTaskDraft"),
    usedUp: called("deleteBacklogItem"),
  });
  const attach = async (): Promise<void> => {
    answers.pickRefs = async () => [FILE];
    (all((n) => n.props["data-testid"] === "refs-pick-files")[0]!.props.onClick as (e: object) => void)({ stopPropagation: noop });
    await until("the file is attached", () => textOf(body).includes("shot.png"));
  };
  const pressSavedCommand = async (over: Partial<Task> = {}): Promise<void> => {
    await open({ backlog: [saved("/permissions")], ...over });
    await until("the saved message can be pressed", () => byLabel("Open the extensions manager")?.props.disabled === false);
    pressSaved("Open the extensions manager");
  };

  describe("typed", () => {
    test("unchanged: the box says that it waits, then the manager opens and the text is used up", async () => {
      await open();
      await type("/permissions");
      await settle();
      await enter("/permissions");
      await settle();
      // At once, not with whatever draws the panel next.
      expect(waits()).toEqual({ send: true, said: true });
      await land([]);
      expect(did()).toEqual({ ...nothing, opened: "permissions", draftCleared: 1 });
      expect(box().props.value).toBe("");
      expect(textOf(body)).not.toContain(LOOKING_UP_HINT);
    });

    test("a question is asked meanwhile: the manager opens, and the question keeps the focus", async () => {
      await open();
      await enter("/permissions");
      await screen!.render(<>{panelOn({})}{createPortal(<Dialog open onClose={noop} question><p>Quit?</p></Dialog>, body as never)}</>);
      await settle();
      const asked = focus.on;
      expect(asked && textOf(asked)).toBe("Quit?");
      await land([]);
      expect(did()).toEqual({ ...nothing, opened: "permissions", draftCleared: 1 });
      expect(focus.on === asked).toBe(true);
    });

    test("the text changed: nothing is done with it, and that is said", async () => {
      await open();
      await enter("/permissions");
      await type("/permissions are wrong here");
      await land([]);
      expect(did()).toEqual(nothing);
      expect(box().props.value).toBe("/permissions are wrong here");
      expect(textOf(body)).toContain(NOT_DONE_HINT);
    });

    test("a file was attached: the text, the file and the draft stay, whoever the command is", async () => {
      for (const commands of [[], [OWN]]) {
        await open();
        await enter("/permissions");
        await attach();
        await land(commands);
        expect(did()).toEqual(nothing);
        expect(box().props.value).toBe("/permissions");
        expect(textOf(body)).toContain("shot.png");
        expect(textOf(body)).toContain(NOT_DONE_HINT);
        await screen!.unmount();
        screen = null;
      }
    });

    test("another task is shown: nothing happens in either, and its box never waited", async () => {
      await open();
      await enter("/permissions");
      await show(OTHER);
      await until("the other task is shown", () => box().props.value === "the other draft");
      expect(waits().said).toBe(false);
      await land([]);
      expect(did()).toEqual(nothing);
      expect(box().props.value).toBe("the other draft");
      expect(textOf(body)).not.toContain(NOT_DONE_HINT);
    });

    test("away and back: the button and the hint still wait, then the command acts", async () => {
      await open();
      await enter("/permissions");
      await show(OTHER);
      await until("the other task is shown", () => box().props.value === "the other draft");
      await show({ draft: { text: "/permissions", references: [] } as never });
      await until("the first task is back", () => box().props.value === "/permissions");
      expect(waits()).toEqual({ send: true, said: true });
      await land([]);
      expect(did()).toEqual({ ...nothing, opened: "permissions", draftCleared: 1 });
      expect(waits().said).toBe(false);
    });

    test("the panel was closed: nothing opens, and the draft stays", async () => {
      await open();
      await enter("/permissions");
      await show(null);
      await until("the panel is gone", () => box() === undefined);
      await land([]);
      expect(did()).toEqual(nothing);
    });

    test("the message was saved for later meanwhile: it is not acted on too", async () => {
      await open();
      await enter("/permissions");
      (all((n) => n.type === "button" && textOf(n).includes("Save for later"))[0]!.props.onClick as () => void)();
      await until("it is saved", () => box().props.value === "");
      await land([OWN]);
      expect(did()).toEqual({ ...nothing, draftCleared: 1 });
      expect(textOf(body)).not.toContain(NOT_DONE_HINT);
      expect(waits().said).toBe(false);
    });

    test("another message is still on its way: nothing is done, and the text stays", async () => {
      answers.addBacklogItem = () => pending();
      await open();
      await enter("/permissions");
      (all((n) => n.type === "button" && textOf(n).includes("Save for later"))[0]!.props.onClick as () => void)();
      await settle();
      await land([]);
      expect(did()).toEqual(nothing);
      expect(box().props.value).toBe("/permissions");
    });
  });

  describe("saved", () => {
    test("unchanged: the manager opens and the message is used up; its Edit waited too", async () => {
      await pressSavedCommand();
      await until("it waits", () => waits().said);
      expect(byLabel("Edit")!.props.disabled).toBe(true);
      await land([]);
      await until("it is used up", () => called("deleteBacklogItem") === 1);
      expect(did()).toEqual({ ...nothing, opened: "permissions", usedUp: 1 });
    });

    test("its text changed, a file was added to it or it is gone: nothing is done, and that is said", async () => {
      for (const backlog of [[saved("/permissions, not now")], [{ ...saved("/permissions"), references: [FILE] }], []]) {
        for (const commands of [[], [OWN]]) {
          await pressSavedCommand();
          await show({ backlog });
          await land(commands);
          expect(did()).toEqual(nothing);
          expect(textOf(body)).toContain(NOT_DONE_HINT);
          await screen!.unmount();
          screen = null;
        }
      }
    });

    test("another task is shown: nothing happens in either", async () => {
      await pressSavedCommand();
      await show({ ...OTHER, backlog: [saved("/permissions")] });
      await until("the other task is shown", () => box().props.value === "the other draft");
      expect(waits().said).toBe(false);
      await land([]);
      expect(did()).toEqual(nothing);
    });

    test("away and back: it still waits, then the message acts", async () => {
      const backlog = [saved("/permissions")];
      await pressSavedCommand();
      await show(OTHER);
      await until("the other task is shown", () => box().props.value === "the other draft");
      await show({ backlog });
      await until("the first task is back", () => byLabel("Open the extensions manager") !== undefined);
      expect(byLabel("Open the extensions manager")!.props.disabled).toBe(true);
      expect(waits().said).toBe(true);
      await land([]);
      await until("it is used up", () => called("deleteBacklogItem") === 1);
      expect(getClaudeExtState().open?.tab).toBe("permissions");
    });

    test("the panel was closed: nothing opens, nothing is sent, and the message stays saved", async () => {
      for (const commands of [[], [OWN]]) {
        await pressSavedCommand();
        await show(null);
        await until("the panel is gone", () => box() === undefined);
        await land(commands);
        expect(did()).toEqual(nothing);
        await screen!.unmount();
        screen = null;
      }
    });

    test("another message is still on its way: it is neither sent nor used up", async () => {
      answers.addBacklogItem = () => pending();
      await pressSavedCommand();
      await type("later");
      (all((n) => n.type === "button" && textOf(n).includes("Save for later"))[0]!.props.onClick as () => void)();
      await settle();
      await land([]);
      expect(did()).toEqual(nothing);
    });
  });

  test("a file attached while a message is sent, or saved for later, stays attached: it did not go with it", async () => {
    for (const [call, press] of [
      ["sendRunInput", () => enter("fix the build")],
      ["addBacklogItem", async () => { await type("fix the build"); (all((n) => n.type === "button" && textOf(n).includes("Save for later"))[0]!.props.onClick as () => void)(); }],
    ] as const) {
      let answer = (_: unknown): void => {};
      answers[call] = () => new Promise((r) => (answer = r));
      await open();
      await press();
      await until("it is on its way", () => called(call) === 1);
      await attach();
      answer(call === "sendRunInput" ? { delivered: true } : task);
      await until("the box is emptied", () => box().props.value === "");
      expect(all((n) => n.props["data-testid"] === "refs-chip").map((n) => n.props.title), call).toEqual([FILE.path]);
      await screen!.unmount();
      screen = null;
    }
  });

  test("a file that went with the message does not stay attached", async () => {
    await open();
    await attach();
    await enter("look at this");
    await until("the box is emptied", () => box().props.value === "");
    expect(sent()).toEqual([expect.stringContaining(FILE.path)]);
    expect(textOf(body)).not.toContain("shot.png");
  });

  test("a file picked for one task is not attached to the one shown when the picker ends, and that is said", async () => {
    let picked = (_: unknown): void => {};
    answers.pickRefs = () => new Promise((r) => (picked = r));
    await open();
    (all((n) => n.props["data-testid"] === "refs-pick-files")[0]!.props.onClick as (e: object) => void)({ stopPropagation: noop });
    await until("the picker is open", () => called("pickRefs") === 1);
    await show(OTHER);
    await until("the other task is shown", () => box().props.value === "the other draft");
    picked([FILE]);
    await settle();
    expect(textOf(body)).not.toContain("shot.png");
    expect(told()).toEqual(["warning: shot.png was not attached: its task was closed or left in the meantime. Open the task and attach the file again."]);
  });

  test("a file attached while the picker is open stays when the picker ends", async () => {
    let picked = (_: unknown): void => {};
    answers.pickRefs = () => new Promise((r) => (picked = r));
    answers.uploadScreenshot = async () => ({ path: FILE.path, basename: "shot.png" });
    await open();
    const chips = () => all((n) => n.props["data-testid"] === "refs-chip").map((n) => n.props.title);
    (all((n) => n.props["data-testid"] === "refs-pick-files")[0]!.props.onClick as (e: object) => void)({ stopPropagation: noop });
    await until("the picker is open", () => called("pickRefs") === 1);
    const file = { name: "shot.png", type: "image/png", size: 4 };
    const item = { kind: "file", type: "image/png", getAsFile: () => file, webkitGetAsEntry: () => null };
    (box().props.onPaste as (e: object) => void)({ preventDefault: noop, clipboardData: { items: [item], files: [file], types: ["Files"], getData: () => "" } });
    await until("the screenshot is attached", () => chips().length === 1);
    picked([{ path: "/tmp/notes.md", isDirectory: false }]);
    await until("the picked file is attached", () => chips().includes("/tmp/notes.md"));
    expect(chips()).toEqual([FILE.path, "/tmp/notes.md"]);
  });

  test("a screenshot pasted before a switch is not put into the task shown then, and that is said", async () => {
    let uploaded = (_: unknown): void => {};
    answers.uploadScreenshot = () => new Promise((r) => (uploaded = r));
    await open();
    const file = { name: "shot.png", type: "image/png", size: 4 };
    const item = { kind: "file", type: "image/png", getAsFile: () => file, webkitGetAsEntry: () => null };
    (box().props.onPaste as (e: object) => void)({ preventDefault: noop, clipboardData: { items: [item], files: [file], types: ["Files"], getData: () => "" } });
    await until("it is uploaded", () => called("uploadScreenshot") === 1);
    await show(OTHER);
    await until("the other task is shown", () => box().props.value === "the other draft");
    uploaded({ path: FILE.path, basename: "shot.png" });
    await settle();
    expect(box().props.value).toBe("the other draft");
    expect(textOf(body)).not.toContain("shot.png");
    expect(told()).toEqual(["warning: shot.png was not attached: its task was closed or left in the meantime. Open the task and attach the file again."]);
  });
});

test("a composer that starts a task says whether the task will have several repositories; the panel names its task instead", async () => {
  const launch = (fileScopes: { name: string; dir: string }[] | null) => createPortal(
    <PromptComposer value="" onChange={noop} agent="claude-code" references={[]} onReferencesChange={noop} fileScope={{ dir: "/repos/one" }} fileScopes={fileScopes} />,
    body as never,
  );
  const asked = () => calls.filter((c) => c.name === "listAgentCapabilities").map((c) => {
    const { workdir, multiRepo } = c.args[0] as { workdir: string; multiRepo?: boolean };
    return `${workdir}${multiRepo ? " multi" : ""}`;
  });
  screen = await mount(<>{launch(null)}</>);
  await until("the one project is read", () => asked().length === 1);
  await screen.render(<>{launch([{ name: "one", dir: "/repos/one" }, { name: "two", dir: "/repos/two" }])}</>);
  await until("both are read", () => asked().length === 3);
  await screen.render(<>{launch([{ name: "one", dir: "/repos/one" }])}</>);
  await until("the one left is read", () => asked().length === 4);
  expect(asked()).toEqual(["/repos/one", "/repos/one multi", "/repos/two multi", "/repos/one multi"]);
});
