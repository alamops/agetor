// What a press of Enter, or a saved message, does with a manager command in the real run panel: what is sent, what stays in the
// box, what opens and what is said. The decision alone is `RunPanel.claude-ext.test.tsx`'s. `bun test` has no DOM: the panel is
// mounted on the bare host of `servers-test-host.ts`, what it asks of a page is answered here with nothing, and every call of the
// API but the few a test answers stays open.
import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test";
import { createPortal } from "react-dom";
import type { AvailableCommand, BacklogMessage, Harness, Run, Task } from "../../../shared/types.ts";
import { api } from "../../lib/api.ts";
import { __forTest, closeClaudeExt, getClaudeExtState } from "../../lib/claude-ext-store.ts";
import { fakeToasts, mount, response, row, textOf, toasts, until, type HostNode, type Screen } from "../claude-ext/servers-test-host.ts";
import { ConfirmProvider } from "../ui/confirm.tsx";
import { LISTS_UNREAD_HINT, MANAGER_SLASH_READ_LIMIT_MS, RunPanel } from "./RunPanel.tsx";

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

async function open(over: Partial<Task> = {}): Promise<void> {
  const panel = (
    <RunPanel
      {...({
        task: { ...task, ...over }, stickyUserMessages: false, agents: [], harnesses, profiles: [], agentModels: {}, harnessModels: {}, homeDir: "/home/dev",
        onOpenSettingsHarnesses: noop, onOpenSettingsAgents: noop, onRunTask: noop, onRefreshModels: noop, onTaskFieldsChanged: noop, onClose: noop, onShowDiff: noop,
        onArchive: noop, onUnarchive: noop, onOpenPullRequest: noop, onViewPullRequest: noop, onViewIssue: noop,
      } as never as Parameters<typeof RunPanel>[0])}
    />
  );
  screen = await mount(<>{createPortal(<ConfirmProvider>{panel}</ConfirmProvider>, body as never)}</>);
  await until("the task's run is read", () => calls.some((c) => c.name === "listRuns") && box() !== undefined);
}
/** Types a message and presses Enter once it can be sent. */
async function enter(text: string): Promise<void> {
  // A controlled field holds what it was drawn with.
  Object.defineProperty(box(), "value", { configurable: true, get(this: HostNode) { return this.props.value; } });
  (box().props.onChange as (e: object) => void)({ target: { value: text, selectionStart: text.length }, currentTarget: { value: text } });
  await until("the message can be sent", () => box().props.value === text && byLabel("Send")?.props.disabled === false);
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
