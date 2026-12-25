// Test support of the Servers tab: `bun test` has no DOM, so a component is mounted in a bare react-reconciler host that keeps
// each element's type, props and children, and a press is the element's own handler called the way React calls it (the same way
// `dictation/DictationSetup.test.tsx` does it). `useConfirm` and the toasts are replaced by recorders.
import { afterAll, mock, spyOn } from "bun:test";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
// @ts-expect-error react-reconciler ships no types here (@types/react-reconciler is not installed)
import createReconciler from "react-reconciler";
// @ts-expect-error see above
import { DiscreteEventPriority, NoEventPriority } from "react-reconciler/constants.js";
import { toast } from "sonner";
import * as realConfirm from "@/components/ui/confirm";
import type { ConfirmOptions } from "@/components/ui/confirm";
import type { ExtContext, Overview, ServerRow, ServersResponse } from "../../../shared/claude-ext.ts";
import { ClaudeExtApiError } from "../../lib/api.ts";
import { answerClaudeExtReplace, getClaudeExtState } from "../../lib/claude-ext-store.ts";

/* ── The host ───────────────────────────────────────────────────────────── */

export interface HostNode {
  type: string;
  props: Record<string, unknown>;
  children: (HostNode | { text: string })[];
}

let priority: unknown = NoEventPriority;
const drop = (p: HostNode, c: HostNode): void => void p.children.splice(p.children.indexOf(c), 1);
const before = (p: HostNode, c: HostNode, at: HostNode): void => {
  if (p.children.includes(c)) drop(p, c);
  p.children.splice(p.children.indexOf(at), 0, c);
};
const last = (p: HostNode, c: HostNode): void => {
  if (p.children.includes(c)) drop(p, c);
  p.children.push(c);
};
const nothing = (): void => {};
const reconciler = createReconciler({
  supportsMutation: true,
  supportsPersistence: false,
  supportsHydration: false,
  isPrimaryRenderer: true,
  noTimeout: -1,
  scheduleTimeout: setTimeout,
  cancelTimeout: clearTimeout,
  getRootHostContext: () => ({}),
  getChildHostContext: (c: unknown) => c,
  prepareForCommit: () => null,
  resetAfterCommit: nothing,
  preparePortalMount: nothing,
  clearContainer: nothing,
  shouldSetTextContent: () => false,
  createInstance: (type: string, props: Record<string, unknown>): HostNode => ({ type, props, children: [] }),
  createTextInstance: (text: string) => ({ text }),
  finalizeInitialChildren: () => false,
  appendInitialChild: last,
  appendChild: last,
  appendChildToContainer: last,
  insertBefore: before,
  insertInContainerBefore: before,
  removeChild: drop,
  removeChildFromContainer: drop,
  commitUpdate: (n: HostNode, _t: string, _o: unknown, props: Record<string, unknown>) => void (n.props = props),
  commitTextUpdate: (n: { text: string }, _o: string, text: string) => void (n.text = text),
  getPublicInstance: (i: HostNode) => Object.assign(asElement(i), { scrollIntoView: nothing }),
  setCurrentUpdatePriority: (p: unknown) => void (priority = p),
  getCurrentUpdatePriority: () => priority,
  // Every update is one `flushSyncWork` draws, with its effects and what those change, as after a click or a key. At the default
  // priority they wait for the scheduler, which on a busy computer can come after the few turns a test waits.
  resolveUpdatePriority: () => DiscreteEventPriority,
  maySuspendCommit: () => false,
  shouldAttemptEagerTransition: () => false,
  trackSchedulerEvent: nothing,
  resolveEventType: () => null,
  resolveEventTimeStamp: () => -1.1,
  requestPostPaintCallback: nothing,
  detachDeletedInstance: nothing,
  beforeActiveInstanceBlur: nothing,
  afterActiveInstanceBlur: nothing,
  prepareScopeUpdate: nothing,
  getInstanceFromNode: () => null,
  getInstanceFromScope: () => null,
  NotPendingTransition: null,
  resetFormInstance: nothing,
});

/** What has the focus, as `document.activeElement` says once `fakeDocument` ran. */
export const focus: { on: HostNode | null } = { on: null };
const roots = new Set<HostNode>();
const contains = (n: HostNode, at: unknown): boolean => n === at || n.children.some((c) => "type" in c && contains(c, at));

/** The parts of an element the components use: the focus, and where the element is. */
const asElement = (n: HostNode): HostNode =>
  Object.defineProperties(n, {
    focus: { configurable: true, value: () => void (focus.on = n) },
    contains: { configurable: true, value: (at: unknown) => contains(n, at) },
    isConnected: { configurable: true, get: () => [...roots].some((r) => contains(r, n)) },
    closest: {
      configurable: true,
      value: (selector: string) => {
        let found: HostNode | null = null;
        for (const r of roots) walk(r, (a) => void (a.props[selector.slice(1, -1)] !== undefined && contains(a, n) && (found = a)));
        return found;
      },
    },
  });

/** A `document` that knows the focus (an element that is gone has none), until the returned function is called. */
export function fakeDocument(): () => void {
  const was = Object.getOwnPropertyDescriptor(globalThis, "document");
  const body = {};
  focus.on = null;
  Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: { body, get activeElement() { return focus.on && [...roots].some((r) => contains(r, focus.on)) ? focus.on : body; } } });
  return () => void (was ? Object.defineProperty(globalThis, "document", was) : delete (globalThis as { document?: unknown }).document);
}

const walk = (n: HostNode, see: (n: HostNode) => void): void => {
  see(n);
  for (const c of n.children) if ("type" in c) walk(c, see);
};

/** The text of a node as a reader gets it. */
export const textOf = (n: HostNode): string => n.children.map((c) => ("text" in c ? c.text : textOf(c))).join("");

export interface Screen {
  all(testId: string, within?: HostNode): HostNode[];
  /** The one element with this test id; throws when there is none. */
  get(testId: string, within?: HostNode): HostNode;
  has(testId: string, within?: HostNode): boolean;
  /** The row of a server. */
  row(name: string): HostNode;
  text(): string;
  press(testId: string, within?: HostNode): Promise<void>;
  type(testId: string, value: string): Promise<void>;
  submit(testId: string): Promise<void>;
  /** Submits the form a field is in. */
  submitAround(testId: string): Promise<void>;
  focus(testId: string): void;
  render(element: ReactElement): Promise<void>;
  unmount(): Promise<void>;
}

const turns = async (n: number): Promise<void> => {
  for (let i = 0; i < n; i++) {
    await new Promise<void>((r) => setImmediate(r));
    reconciler.flushSyncWork();
  }
};

/** Waits for a condition, and fails with its name when it does not come. */
export async function until(what: string, holds: () => boolean): Promise<void> {
  const end = Date.now() + 4_000;
  while (!holds()) {
    if (Date.now() > end) throw new Error(`never happened: ${what}`);
    await turns(1);
  }
}

export async function mount(element: ReactElement): Promise<Screen> {
  const root: HostNode = { type: "root", props: {}, children: [] };
  roots.add(root);
  const container = reconciler.createContainer(root, 1, null, false, null, "t", nothing, (e: unknown) => { throw e; }, nothing, nothing, null);
  const update = async (el: ReactElement | null): Promise<void> => {
    reconciler.updateContainerSync(el, container, null, null);
    reconciler.flushSyncWork();
    await turns(4);
  };
  const all = (testId: string, within = root): HostNode[] => {
    const found: HostNode[] = [];
    walk(within, (n) => void (n.props["data-testid"] === testId && found.push(n)));
    return found;
  };
  const get = (testId: string, within?: HostNode): HostNode => {
    const [node] = all(testId, within);
    if (!node) throw new Error(`no ${testId} in: ${textOf(within ?? root)}`);
    return node;
  };
  await update(element);
  return {
    all,
    get,
    has: (testId, within) => all(testId, within).length > 0,
    row(name) {
      const row = all("claude-ext-servers-row").find((r) => r.props["data-name"] === name);
      if (!row) throw new Error(`no row ${name}`);
      return row;
    },
    text: () => textOf(root),
    async press(testId, within) {
      const node = get(testId, within);
      const { props } = node;
      if (props.disabled) throw new Error(`${testId} is disabled`);
      (props.onClick as (e: object) => void)({ preventDefault: nothing, defaultPrevented: false, currentTarget: asElement(node) });
      await turns(4);
    },
    async type(testId, value) {
      (get(testId).props.onChange as (e: object) => void)({ target: { value } });
      await turns(2);
    },
    async submit(testId) {
      (get(testId).props.onSubmit as (e: object) => void)({ preventDefault: nothing });
      await turns(4);
    },
    async submitAround(testId) {
      let form: HostNode | null = null;
      const field = get(testId);
      walk(root, (n) => void (n.type === "form" && contains(n, field) && (form = n)));
      if (!form) throw new Error(`${testId} is in no form`);
      ((form as HostNode).props.onSubmit as (e: object) => void)({ preventDefault: nothing });
      await turns(4);
    },
    focus: (testId) => void (focus.on = asElement(get(testId))),
    render: update,
    async unmount() {
      await update(null);
      roots.delete(root);
    },
  };
}

/* ── The recorders ──────────────────────────────────────────────────────── */

const words = (node: ReactNode): string => renderToStaticMarkup(node as ReactElement).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

export interface Asked {
  title: string;
  text: string;
  confirmLabel: string | undefined;
  destructive: boolean;
}
/** Every confirmation that was opened, and what the user answers to the next ones. */
export const confirms: { asked: Asked[]; answer: boolean } = { asked: [], answer: true };

const confirmSnapshot = { ...realConfirm };
/** Call it at the top of the file, before the component is imported; `bun test` shares one module registry, so it is put back. */
export function fakeConfirm(): void {
  const confirm = async (o: ConfirmOptions): Promise<boolean> => {
    confirms.asked.push({ title: o.title, text: words(o.description), confirmLabel: o.confirmLabel, destructive: o.variant === "destructive" });
    return confirms.answer;
  };
  void mock.module("@/components/ui/confirm", () => ({ ...confirmSnapshot, useConfirm: () => confirm }));
  afterAll(() => {
    void mock.module("@/components/ui/confirm", () => confirmSnapshot);
  });
}

export interface Told {
  kind: "success" | "error" | "warning" | "info";
  title: string;
  text: string;
  /** It stays until it is closed. */
  stays: boolean;
}
export const toasts: Told[] = [];
/** The buttons the recorded toasts carry, apart from `toasts` so that a test can compare those whole. */
export const toastActions: { title: string; label: string; press: () => void }[] = [];
/** Each toast's text as it is drawn, apart from `toasts` for the same reason: whether its line breaks are kept. */
export const toastMarkup: string[] = [];
/** Records the toasts instead of showing them, until the returned function is called. */
export function fakeToasts(): () => void {
  toasts.length = 0;
  toastActions.length = 0;
  toastMarkup.length = 0;
  type Options = { description?: ReactNode; duration?: number; action?: { label: string; onClick: () => void } };
  const spies = (["success", "error", "warning", "info"] as const).map((kind) =>
    spyOn(toast, kind).mockImplementation(((title: string, o?: Options) => {
      toasts.push({ kind, title, text: words(o?.description), stays: o?.duration === Infinity });
      toastMarkup.push(renderToStaticMarkup(o?.description as ReactElement));
      if (o?.action) toastActions.push({ title, label: o.action.label, press: o.action.onClick });
      return 0;
    }) as never));
  return () => spies.forEach((s) => s.mockRestore());
}

/** The core's answer when a change would take away what only another account of the stack has. */
export const stackReplaces = (): ClaudeExtApiError => {
  const replaces = [{ harnessId: "h2", label: "Backup", kind: "setting" as const, text: "mcpServers" }];
  return new ClaudeExtApiError("It would replace what Backup has.", 409, { error: "It would replace what Backup has.", code: "ext-stack-replaces", replaces, accept: "a1" });
};
/** Answers "Cancel" to the question `stackReplaces` makes the store ask. */
export async function declineStackQuestion(): Promise<void> {
  await until("the stack question is asked", () => getClaudeExtState().replace.length === 1);
  answerClaudeExtReplace(getClaudeExtState().replace[0]!.id, false);
}

/* ── Fixtures ───────────────────────────────────────────────────────────── */

export const context = (over: Partial<ExtContext> = {}): ExtContext => ({
  harnessId: "claude-work",
  harnessLabel: "Work",
  email: "dev@example.com",
  taskId: "t1",
  answeredBy: "live",
  project: "listed",
  scopes: ["user", "local", "project"],
  turnOpen: false,
  hasConversation: false,
  claudeVersion: "2.1.350",
  stack: null,
  ...over,
});

export const row = (name: string, over: Partial<ServerRow> = {}): ServerRow => ({
  name,
  source: "user",
  sourceLabel: "All my projects",
  scope: "user",
  status: "connected",
  config: null,
  toolCount: null,
  actions: [],
  ...over,
});

export const FOLDER = "/repos/shop";
/** A server of the repository nobody decided on. */
export const pendingRow = (name: string, over: Partial<NonNullable<ServerRow["project"]>> = {}, more: Partial<ServerRow> = {}): ServerRow =>
  row(name, {
    source: "project",
    sourceLabel: over.folder ?? FOLDER,
    scope: "project",
    status: "held-new",
    project: { folder: FOLDER, fingerprint: `fp-${name}`, state: "new", entry: { command: "node", args: ["srv.js"], env: { TOKEN: "plain-in-file" } }, liveConnect: true, ...over },
    actions: ["approve", "reject"],
    ...more,
  });

export const response = (servers: ServerRow[], over: Partial<ServersResponse> = {}): ServersResponse => ({
  context: context(),
  servers,
  strict: null,
  holdOff: false,
  censusAt: null,
  ...over,
});

export const overview = (over: Partial<Overview> = {}): Overview => ({
  session: "live",
  supported: true,
  pending: [],
  attention: [],
  asks: [],
  quiet: 0,
  waitingChanges: 0,
  restart: null,
  strict: null,
  holdOff: false,
  violations: [],
  ...over,
});
