// The Conversation tab's waiting dot in the real run panel: it has words of its own ("waiting for you") only where nothing on
// screen says it already. On the Conversation tab with no card open the extensions' notice is in view and says it, so the dot is
// hidden from a screen reader; on another tab, or with a card open, it is the one that tells. `bun test` has no DOM: the panel is
// mounted on the bare host of `servers-test-host.ts`, as `RunPanel.slash-send.test.tsx` does, and every call of the API but the
// few answered here stays open.
import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test";
import { createPortal } from "react-dom";
import type { Harness, Run, Task } from "../../../shared/types.ts";
import { api, type PendingInteraction } from "../../lib/api.ts";
import { __forTest } from "../../lib/claude-ext-store.ts";
import { fakeToasts, focus, mount, overview, until, type HostNode, type Screen } from "../claude-ext/servers-test-host.ts";
import { ConfirmProvider } from "../ui/confirm.tsx";
import { RunPanel } from "./RunPanel.tsx";

const task = {
  id: "t1", title: "Fix it", prompt: "p", column: "review", agent: "claude-code", workdir: "/repos/shop", isolation: "none", createdAt: 1, updatedAt: 1, runId: "r1", backlog: [], references: [], plans: [], draft: null, openTerminalCount: 0, pendingInteractionCount: 0,
} as unknown as Task;
const run = { id: "r1", taskId: "t1", agent: "claude-code", status: "succeeded", startedAt: 1, endedAt: 2 } as unknown as Run;
const harnesses = [{ id: "claude-code", kind: "claude-code", label: "Claude Code", enabled: true }] as unknown as Harness[];
const card: PendingInteraction = {
  kind: "tmux_prompt", id: "i1", taskId: "t1", runId: "r1", paneText: "Allow this command?", choices: [{ key: "1", label: "Yes" }, { key: "2", label: "No" }], fingerprint: "f1", createdAt: 1,
};
const pending = <T,>(): Promise<T> => new Promise<T>(() => {});

let answers: Partial<Record<keyof typeof api, (...args: never[]) => unknown>>;
let spies: Mock<(...args: never[]) => unknown>[];
let screen: Screen | null;
let body: HostNode;
let noToasts: () => void;
let restore: (() => void)[];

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

beforeEach(() => {
  __forTest.reset();
  restore = [];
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
    // A server that failed: the extensions' notice, on the Conversation tab, has something for the person.
    getClaudeExtOverview: async () => overview({ attention: [{ name: "docs", status: "failed" }] }),
    listPendingInteractions: async () => [],
  };
  spies = [];
  for (const name of Object.keys(api) as (keyof typeof api)[]) {
    if (typeof api[name] !== "function") continue;
    spies.push(spyOn(api, name as "getTask").mockImplementation(((...args: never[]) => answers[name]?.(...args) ?? pending()) as never) as never);
  }
  __forTest.setApi(api);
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
const byTestId = (id: string): HostNode | undefined => {
  let found: HostNode | undefined;
  walk(body, (n) => void (found ??= n.props["data-testid"] === id ? n : undefined));
  return found;
};
const dot = (): HostNode | undefined => byTestId("task-panel-waiting-dot");
/** What a screen reader is given of the dot: hidden, or its words. */
const dotSays = (): unknown => {
  const d = dot();
  return d && { hidden: d.props["aria-hidden"] ?? null, label: d.props["aria-label"] ?? null };
};
const HIDDEN = { hidden: true, label: null };
const TELLS = { hidden: null, label: "waiting for you" };

async function open(): Promise<void> {
  screen = await mount(
    <>
      {createPortal(
        <ConfirmProvider>
          <RunPanel
            {...({
              task, stickyUserMessages: false, agents: [], harnesses, profiles: [], agentModels: {}, harnessModels: {}, homeDir: "/home/dev",
              onOpenSettingsHarnesses: noop, onOpenSettingsAgents: noop, onRunTask: noop, onRefreshModels: noop, onTaskFieldsChanged: noop, onClose: noop, onShowDiff: noop,
              onArchive: noop, onUnarchive: noop, onOpenPullRequest: noop, onViewPullRequest: noop, onViewIssue: noop,
            } as never as Parameters<typeof RunPanel>[0])}
          />
        </ConfirmProvider>,
        body as never,
      )}
    </>,
  );
}
async function selectTab(tab: string): Promise<void> {
  (byTestId(`task-panel-tab-${tab}`)!.props.onClick as () => void)();
  await until(`the ${tab} tab is selected`, () => byTestId(`task-panel-tab-${tab}`)?.props["aria-selected"] === true);
}

describe("the Conversation tab's waiting dot", () => {
  test("with no card open, on the Conversation tab, has no words: the extensions' notice there says it", async () => {
    await open();
    await until("the dot is shown", () => dot() !== undefined);
    expect(byTestId("task-panel-tab-conversation")!.props["aria-selected"]).toBe(true);
    expect(dotSays()).toEqual(HIDDEN);
  });

  test("on another tab, where the notice is out of view, says that the task waits for the person; back again it has none", async () => {
    await open();
    await until("the dot is shown", () => dot() !== undefined);
    await selectTab("runs");
    expect(dotSays()).toEqual(TELLS);
    await selectTab("conversation");
    expect(dotSays()).toEqual(HIDDEN);
  });

  test("with a card open, says it on the Conversation tab too", async () => {
    answers.listPendingInteractions = async () => [card];
    await open();
    await until("the card is read", () => byTestId("task-panel-waiting") !== undefined);
    expect(byTestId("task-panel-tab-conversation")!.props["aria-selected"]).toBe(true);
    expect(dotSays()).toEqual(TELLS);
  });
});
