/**
 * The Plugins tab without a DOM: the controller with a fake core, what is asked first, what each state draws, and the mounted
 * tab. Jobs go through the real store.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { useState, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ConfirmOptions } from "@/components/ui/confirm";
import { ClaudeExtApiError, api as realApi } from "@/lib/api";
import {
  __forTest,
  answerClaudeExtReplace,
  claudeExtHeldOf,
  createClaudeExtReader,
  getClaudeExtState,
  isClaudeExtBusy,
  runClaudeExtAction,
  setClaudeExtStreamReady,
  watchClaudeExtOverview,
  type ClaudeExtIntent,
  type ClaudeExtReadState,
} from "@/lib/claude-ext-store";
import { ApiTransitError } from "@/lib/net-retry";
import {
  extErrorStatus,
  type ExtContext,
  type ExtErrorBody,
  type ExtJob,
  type ExtScope,
  type Overview,
  type PluginRow,
  type PluginsResponse,
} from "../../../shared/claude-ext.ts";
import { confirms, fakeConfirm, fakeToasts, mount, textOf, toasts, until, type HostNode, type Screen } from "./servers-test-host.ts";

fakeConfirm();
const { PluginsTab, PluginsView, catalogOf, changeTold, createPluginsController, findPlugins, heldChanges, matchesPlugin, pluginsAsk, removeMarketplaceText, updateTitle } = await import("./PluginsTab.tsx");
type Deps = Parameters<typeof createPluginsController>[0];
type ViewProps = Parameters<typeof PluginsView>[0];

const TASK: ExtScope = { task: "t1" };
const CONTEXT: ExtContext = {
  harnessId: "h1", harnessLabel: "Work", email: null, taskId: "t1", answeredBy: "files", project: "listed",
  scopes: ["user", "local", "project"], turnOpen: false, hasConversation: true, claudeVersion: "2.1.350", stack: null,
};
const row = (over: Partial<PluginRow> = {}): PluginRow => ({
  id: "notes@acme", name: "Notes", marketplace: "acme", version: "1.2.0", scope: "user", enabled: true, description: "Takes notes",
  actions: ["disable", "options", "update", "uninstall"], ...over,
});
const list = (over: Partial<PluginsResponse> = {}): PluginsResponse => ({
  context: CONTEXT,
  installed: [row()],
  available: [{ id: "maps@acme", name: "Maps", marketplace: "acme", description: "Draws maps", category: "geo" }],
  marketplaces: [{ name: "acme", source: "acme/plugins", actions: ["update", "remove"] }],
  elsewhere: [],
  ...over,
});
const overview = (over: Partial<Overview> = {}): Overview => ({
  session: "live", supported: true, pending: [], attention: [], asks: [], quiet: 0, waitingChanges: 0, restart: null, strict: null, holdOff: false, violations: [], stack: null, ...over,
});
const refusal = (body: ExtErrorBody): ClaudeExtApiError => new ClaudeExtApiError(body.error, extErrorStatus(body.code), body);
const wantsCommand = (command: string, hash: string): ExtErrorBody => ({ code: "ext-confirm-command", error: `It is installed by running a command: ${hash}`, command, hash });
const OK = { ok: true, waiting: 0, held: false } as const;
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/* ── The fake core ──────────────────────────────────────────────────────── */

type Answer = unknown | (() => unknown);
/** Answers by method name, in order; what was called, with its arguments after the scope. */
let answers: Record<string, Answer[]> = {};
let called: [string, ...unknown[]][] = [];
let jobs: Record<string, ExtJob> = {};
const api = new Proxy({}, {
  get: (_t, method: string) => async (_scope: ExtScope, ...args: unknown[]) => {
    called.push([method, ...args]);
    const next = answers[method]?.shift();
    const answer = typeof next === "function" ? await (next as () => unknown)() : next;
    if (answer instanceof Error) throw answer;
    if (answer === undefined) throw new Error(`no answer for ${method}`);
    return answer;
  },
}) as NonNullable<Deps["api"]>;
const changes = () => called.filter(([m]) => !/^get/.test(m));

interface Told { kind: string; title: string; description?: string; duration?: number; action?: { label: string; onClick: (e: { preventDefault(): void }) => void } }
let told: Told[] = [];
const tell = (kind: string) => (title: string, { description, ...o }: { description?: ReactNode } = {}) => {
  told.push({ kind, title, ...o, ...(description === undefined ? {} : { description: renderToStaticMarkup(<>{description}</>).replace(/<[^>]+>/g, "") }) } as Told);
  return 0;
};
const toast = { success: tell("success"), warning: tell("warning"), error: tell("error") } as unknown as NonNullable<Deps["toast"]>;

let timers: (() => void)[] = [];
let formShown = true;
function tab(scope: ExtScope = TASK) {
  const c = createPluginsController({ scope, formShown: () => formShown, api, toast });
  return { c, detach: c.attach() };
}
/** The core's job ended; the store looks at it again. */
async function end(id: string, job: ExtJob): Promise<void> {
  jobs[id] = job;
  for (const fn of timers.splice(0)) fn();
  await settle();
}

beforeEach(() => {
  __forTest.reset();
  answers = { getClaudeExtPluginDetails: [{ id: "maps@acme", text: "Skills: 1", source: "acme/plugins" }] };
  [called, told, timers, jobs, formShown] = [[], [], [], {}, true];
  __forTest.setApi({ getClaudeExtOverview: async () => overview(), getClaudeExtJob: async (_s, id) => jobs[id] ?? { state: "running" } });
  __forTest.setSchedule((fn, ms) => {
    // The limit of a read is not what these tests wait for.
    if (ms < 30_000) timers.push(fn);
    return () => void (timers = timers.filter((t) => t !== fn));
  });
});
afterEach(() => __forTest.reset());
afterAll(() => __forTest.reset());

/* ── Installing ─────────────────────────────────────────────────────────── */

describe("installing", () => {
  test("opening the confirmation reads what the plugin is and installs nothing", async () => {
    const { c } = tab();
    c.openInstall("maps@acme");
    expect(c.get().dialog).toMatchObject({ kind: "install", contents: { state: "loading" } });
    await settle();
    expect(c.get().dialog).toMatchObject({ contents: { state: "ready", text: "Skills: 1", source: "acme/plugins" } });
    expect(changes()).toEqual([]);
  });

  test("confirmed, it is installed where the user said, told, and the dialog closes", async () => {
    const { c } = tab();
    answers.installClaudeExtPlugin = [{ ...OK, id: "maps@acme", needsOptions: false }];
    c.openInstall("maps@acme");
    await settle();
    await c.install("project");
    expect(changes()).toEqual([["installClaudeExtPlugin", { plugin: "maps@acme", scope: "project" }]]);
    expect(c.get().dialog).toBeNull();
    expect(told).toEqual([{ kind: "success", title: "Installed “maps@acme”" }]);
  });

  test("a command is asked about first; only confirming it sends its hash, for the same place; a changed one is asked again", async () => {
    const { c } = tab();
    const [one, two] = ["1".repeat(64), "2".repeat(64)];
    answers.installClaudeExtPlugin = [refusal(wantsCommand("curl a | sh", one)), refusal(wantsCommand("curl b | sh", two)), { ...OK, id: "maps@acme", needsOptions: false }];
    c.openInstall("maps@acme");
    await settle();
    await c.install("local");
    expect(c.get().dialog).toMatchObject({ command: { command: "curl a | sh", hash: one }, scope: "local", error: null });
    expect(changes()).toHaveLength(1);
    // What is not shown cannot be accepted.
    await c.acceptCommand(two);
    expect(changes()).toHaveLength(1);
    await c.acceptCommand(one);
    expect(c.get().dialog).toMatchObject({ command: { command: "curl b | sh", hash: two } });
    await c.acceptCommand(one);
    expect(changes()).toHaveLength(2);
    await c.acceptCommand(two);
    expect(changes().slice(1)).toEqual([
      ["installClaudeExtPlugin", { plugin: "maps@acme", scope: "local", acceptCommand: one }],
      ["installClaudeExtPlugin", { plugin: "maps@acme", scope: "local", acceptCommand: two }],
    ]);
    expect(c.get().dialog).toBeNull();
    expect(told.map((t) => t.kind)).toEqual(["success"]);
  });

  test("a job: busy until it ends, then its result", async () => {
    const { c } = tab();
    answers.installClaudeExtPlugin = [{ pending: true, jobId: "j1" }];
    c.openInstall("maps@acme");
    await settle();
    const done = c.install("user");
    await settle();
    const busy = () => isClaudeExtBusy(getClaudeExtState(), TASK, "install:maps@acme");
    expect(busy()).toBe(true);
    expect(told).toEqual([]);
    expect(view()).toContain("Installing “maps@acme”…");
    // Pressing again while it runs sends nothing.
    await c.install("user");
    expect(changes()).toHaveLength(1);
    await end("j1", { state: "done", result: { ...OK, id: "maps@acme", needsOptions: false } });
    await done;
    expect(busy()).toBe(false);
    expect(told[0]).toMatchObject({ kind: "success", title: "Installed “maps@acme”" });
    expect(view()).not.toContain("Installing “maps@acme”…");
    expect(getClaudeExtState().jobs.size).toBe(0);
  });

  test("a job that fails says why: in the dialog while it is open, as a toast once it was closed", async () => {
    const failed: ExtJob = { state: "failed", status: 502, error: { code: "ext-claude-failed", error: "Plugin not found" } };
    const { c } = tab();
    answers.installClaudeExtPlugin = [{ pending: true, jobId: "j1" }, { pending: true, jobId: "j2" }];
    c.openInstall("maps@acme");
    await settle();
    const first = c.install("user");
    await settle();
    await end("j1", failed);
    await first;
    expect(c.get().dialog).toMatchObject({ error: { message: "Plugin not found" } });
    expect(told).toEqual([]);
    const second = c.install("user");
    await settle();
    expect(c.get().dialog).toMatchObject({ error: null });
    c.closeDialog();
    await end("j2", failed);
    await second;
    expect(c.get().dialog).toBeNull();
    expect(told).toEqual([{ kind: "error", title: "Couldn't install “maps@acme”", description: "Plugin not found", duration: Infinity }]);
  });

  test("an install retried in another place still belongs to its dialog: it closes when that works", async () => {
    const { c } = tab();
    answers.installClaudeExtPlugin = [refusal({ code: "ext-claude-failed", error: "No room here" }), { ...OK, id: "maps@acme", needsOptions: false }];
    c.openInstall("maps@acme");
    await settle();
    await c.install("user");
    expect(c.get().dialog).toMatchObject({ kind: "install", scope: "user", error: { message: "No room here" } });
    expect(told).toEqual([]);
    await c.install("project");
    // The place is the one tried now, before the answer comes.
    expect(changes().at(-1)).toEqual(["installClaudeExtPlugin", { plugin: "maps@acme", scope: "project" }]);
    expect(c.get().dialog).toBeNull();
    expect(told).toEqual([{ kind: "success", title: "Installed “maps@acme”" }]);
  });

  test("an install retried in another place that wants a command asks it in the open dialog, for that place", async () => {
    const { c } = tab();
    const hash = "3".repeat(64);
    answers.installClaudeExtPlugin = [refusal({ code: "ext-claude-failed", error: "No room here" }), refusal(wantsCommand("curl c | sh", hash)), { ...OK, id: "maps@acme", needsOptions: false }];
    c.openInstall("maps@acme");
    await settle();
    await c.install("user");
    await c.install("local");
    expect(c.get().dialog).toMatchObject({ kind: "install", scope: "local", command: { command: "curl c | sh", hash }, error: null });
    expect(told).toEqual([]);
    await c.acceptCommand(hash);
    expect(changes().at(-1)).toEqual(["installClaudeExtPlugin", { plugin: "maps@acme", scope: "local", acceptCommand: hash }]);
    expect(c.get().dialog).toBeNull();
  });

  test("a command asked for after the dialog was closed opens nothing by itself: a toast offers it, also when the tab is gone", async () => {
    const { c, detach } = tab();
    const body = wantsCommand("curl a | sh", "1".repeat(64));
    answers.installClaudeExtPlugin = [{ pending: true, jobId: "j1" }];
    c.openInstall("maps@acme");
    await settle();
    const done = c.install("user");
    await settle();
    c.closeDialog();
    await end("j1", { state: "failed", status: 409, error: body });
    await done;
    expect(c.get().dialog).toBeNull();
    expect(told[0]).toMatchObject({ kind: "warning", title: "“maps@acme” wants to run a command first", action: { label: "Review" } });
    // Over another dialog it opens nothing, and the toast stays.
    answers.getClaudeExtPluginOptions = [{ id: "notes@acme", options: [] }];
    c.openOptions("notes@acme");
    let kept = 0;
    told[0]!.action!.onClick({ preventDefault: () => kept++ });
    expect(c.get().dialog?.kind).toBe("options");
    expect(kept).toBe(1);
    c.closeDialog();
    told[0]!.action!.onClick({ preventDefault: () => kept++ });
    expect(c.get().dialog).toMatchObject({ kind: "install", command: { command: "curl a | sh" }, scope: "user" });
    detach();
    told[0]!.action!.onClick({ preventDefault: () => kept++ });
    expect(getClaudeExtState().open).toMatchObject({ scope: TASK, tab: "plugins", intent: { kind: "install", argument: "maps@acme" } });
    expect(kept).toBe(1);
  });

  test("a plugin with options that need a value: its form comes next, or is offered when the dialog was closed", async () => {
    const result = { ...OK, id: "maps@acme", needsOptions: true };
    const { c } = tab();
    answers.installClaudeExtPlugin = [result, { pending: true, jobId: "j1" }];
    answers.getClaudeExtPluginOptions = [{ id: "maps@acme", options: [] }, { id: "maps@acme", options: [] }];
    answers.getClaudeExtPluginDetails!.push({ id: "maps@acme", text: "", source: null });
    c.openInstall("maps@acme");
    await settle();
    await c.install("user");
    expect(c.get().dialog).toMatchObject({ kind: "options", id: "maps@acme" });
    expect(told[0]!.action).toBeUndefined();

    c.openInstall("maps@acme");
    await settle();
    const done = c.install("user");
    await settle();
    c.closeDialog();
    await end("j1", { state: "done", result });
    await done;
    expect(c.get().dialog).toBeNull();
    told[1]!.action!.onClick({ preventDefault() {} });
    expect(c.get().dialog).toMatchObject({ kind: "options", id: "maps@acme" });
  });

  test("an answer about a plugin whose dialog was left does not land in the next one", async () => {
    const { c } = tab();
    let answer!: (v: unknown) => void;
    answers.getClaudeExtPluginDetails = [() => new Promise((r) => (answer = r)), { id: "b@acme", text: "B", source: null }];
    c.openInstall("a@acme");
    await settle();
    c.openInstall("b@acme");
    answer({ id: "a@acme", text: "A", source: null });
    await settle();
    expect(c.get().dialog).toMatchObject({ id: "b@acme", contents: { state: "ready", text: "B" } });
  });

  test("the same plugin opened again: the look that was left does not fail the new one", async () => {
    const { c } = tab();
    let fail!: (e: Error) => void;
    answers.getClaudeExtPluginDetails = [() => new Promise((_, reject) => (fail = reject)), () => new Promise(() => {})];
    c.openInstall("a@acme");
    await settle();
    c.closeDialog();
    c.openInstall("a@acme");
    fail(new Error("aborted"));
    await settle();
    expect(called).toHaveLength(2);
    expect(c.get().dialog).toMatchObject({ contents: { state: "loading" } });
  });

  test("a look given up at its limit ends its request, as one whose dialog was closed does", async () => {
    const limits: (() => void)[] = [];
    __forTest.setSchedule((fn, ms) => {
      if (ms === 300_000) limits.push(fn);
      return () => {};
    });
    const { c } = tab();
    answers.getClaudeExtPluginDetails = [() => new Promise(() => {}), () => new Promise(() => {})];
    c.openInstall("maps@acme");
    await until("the look is sent", () => called.length === 1 && limits.length === 1);
    const signalOf = (i: number) => (called[i]![2] as { signal?: AbortSignal } | undefined)?.signal;
    expect(signalOf(0)?.aborted).toBe(false);
    limits[0]!();
    expect(signalOf(0)?.aborted).toBe(true);
    await until("it says so", () => c.get().dialog !== null && "contents" in c.get().dialog! && (c.get().dialog as { contents: { state: string } }).contents.state === "failed");
    // The dialog closed while its look is sent ends it too.
    c.closeDialog();
    c.openInstall("maps@acme");
    await until("the second look is sent", () => called.length === 2);
    c.closeDialog();
    expect(signalOf(1)?.aborted).toBe(true);
  });

  test("a look whose dialog was closed while it waited for its turn is never sent", async () => {
    const { c } = tab();
    let free!: () => void;
    const other = runClaudeExtAction({ scope: TASK, key: "other", readOnly: true, run: () => new Promise<typeof OK>((resolve) => void (free = () => resolve(OK))) });
    await until("the other look is sent", () => free !== undefined);
    c.openInstall("maps@acme");
    await settle();
    c.closeDialog();
    free();
    await other;
    for (let i = 0; i < 5; i++) await settle();
    expect(called).toEqual([]);
  });

  test("the marketplace's own words are passed on beside what Claude Code shows", async () => {
    const { c } = tab();
    answers.getClaudeExtPluginDetails = [{ id: "maps@acme", text: "maps@acme\nVersion: 1", source: "acme/plugins", description: "The best maps" }];
    c.openInstall("maps@acme");
    await settle();
    expect(c.get().dialog).toMatchObject({ contents: { state: "ready", text: "maps@acme\nVersion: 1", description: "The best maps" } });
  });

  test("contents that cannot be read can be read again", async () => {
    const { c } = tab();
    answers.getClaudeExtPluginDetails = [new Error("no answer"), { id: "maps@acme", text: "A", source: null }];
    c.openInstall("maps@acme");
    await settle();
    expect(c.get().dialog).toMatchObject({ contents: { state: "failed", error: "no answer" } });
    c.readAgain();
    await settle();
    expect(c.get().dialog).toMatchObject({ contents: { state: "ready" } });
  });
});

/* ── Rows, options, marketplaces ────────────────────────────────────────── */

describe("changes to what is installed", () => {
  test("each is made in the scope of its row, and told", async () => {
    const { c } = tab();
    answers = { disableClaudeExtPlugin: [OK], enableClaudeExtPlugin: [OK], uninstallClaudeExtPlugin: [refusal({ code: "ext-claude-failed", error: "not installed" })], updateClaudeExtPlugin: [{ ...OK, changed: true }] };
    for (const verb of ["disable", "enable", "uninstall", "update"] as const) await c.act(verb, row({ scope: "project" }));
    expect(called.map(([m, id, body]) => [m, id, body])).toEqual(["disable", "enable", "uninstall", "update"].map((v) => [`${v}ClaudeExtPlugin`, "notes@acme", { scope: "project" }]));
    expect(told.map((t) => [t.kind, t.title])).toEqual([
      ["success", "Switched off “notes@acme”"], ["success", "Switched on “notes@acme”"], ["error", "Couldn't uninstall “notes@acme”"], ["success", "Updated “notes@acme”"],
    ]);
    expect(told[2]!.description).toBe("not installed");
    await c.act("disable", row({ scope: "managed" }));
    expect(called).toHaveLength(4);
  });

  test("an update that wants a command shows it, and runs it only when it is confirmed", async () => {
    const { c } = tab();
    const hash = "3".repeat(64);
    answers = { updateClaudeExtPlugin: [refusal(wantsCommand("make", hash)), OK] };
    await c.act("update", row());
    expect(c.get().dialog).toMatchObject({ kind: "update", id: "notes@acme", command: { command: "make" } });
    await c.acceptCommand(hash);
    expect(called[1]).toEqual(["updateClaudeExtPlugin", "notes@acme", { scope: "user", acceptCommand: hash }]);
    expect(c.get().dialog).toBeNull();
  });

  test("an update says \"Updated\" only when Claude said something newer was installed", async () => {
    const { c } = tab();
    answers = {
      updateClaudeExtPlugin: [{ ...OK, changed: true }, { ...OK, changed: false }, OK],
      updateClaudeExtMarketplace: [{ ...OK, changed: false }, OK],
    };
    for (let i = 0; i < 3; i++) await c.act("update", row());
    await c.marketplace("update", "acme");
    await c.marketplace("update", "acme");
    expect(told.map((t) => t.title)).toEqual([
      "Updated “notes@acme”",
      "“notes@acme” is up to date. Nothing was changed.",
      "Looked for an update of “notes@acme”. Claude Code did not say whether there was one.",
      "The marketplace “acme” is up to date. Nothing was changed.",
      "Looked for an update of the marketplace “acme”. Claude Code did not say whether there was one.",
    ]);
    expect(updateTitle("the marketplace “acme”", true)).toBe("Updated the marketplace “acme”");
  });

  test("a plugin in two places: what is asked about one stays its own, and the other's question is offered beside it", async () => {
    const { c } = tab();
    const [one, two] = ["1".repeat(64), "2".repeat(64)];
    answers = { updateClaudeExtPlugin: [refusal(wantsCommand("make user", one)), refusal(wantsCommand("make project", two)), OK] };
    await c.act("update", row({ scope: "user" }));
    await c.act("update", row({ scope: "project" }));
    expect(c.get().dialog).toMatchObject({ kind: "update", scope: "user", command: { command: "make user", hash: one } });
    expect(told).toMatchObject([{ kind: "warning", title: "“notes@acme” wants to run a command first" }]);
    // The project's hash cannot run the user's question.
    await c.acceptCommand(two);
    expect(changes()).toHaveLength(2);
    await c.acceptCommand(one);
    expect(changes()[2]).toEqual(["updateClaudeExtPlugin", "notes@acme", { scope: "user", acceptCommand: one }]);
  });

  test("an update of one place that ends leaves the open question of the other place alone", async () => {
    const { c } = tab();
    const hash = "5".repeat(64);
    answers = { updateClaudeExtPlugin: [refusal(wantsCommand("make project", hash)), { ...OK, changed: true }] };
    await c.act("update", row({ scope: "project" }));
    expect(c.get().dialog).toMatchObject({ scope: "project", command: { hash } });
    await c.act("update", row({ scope: "user" }));
    expect(c.get().dialog).toMatchObject({ scope: "project", command: { hash } });
    expect(told).toMatchObject([{ kind: "success", title: "Updated “notes@acme”" }]);
  });

  test("a change the user cancelled when asked what the stack's other accounts would lose is not told", async () => {
    const { c } = tab();
    const replaces = [{ harnessId: "h2", label: "Backup", kind: "setting" as const, text: "enabledPlugins" }];
    answers = { enableClaudeExtPlugin: [refusal({ code: "ext-stack-replaces", error: "It would replace what Backup has.", replaces, accept: "a1" })] };
    const done = c.act("enable", row({ enabled: false }));
    await until("the question is asked", () => getClaudeExtState().replace.length === 1);
    answerClaudeExtReplace(getClaudeExtState().replace[0]!.id, false);
    await done;
    expect(told).toEqual([]);
  });

  test("an outcome Claude Code could not confirm is shown in its words, and the list is read again", async () => {
    const { c } = tab();
    let reads = 0;
    const error = "Claude Code did not finish within 120 seconds and was stopped. The change may have been made: check before you try again.";
    answers = { uninstallClaudeExtPlugin: [refusal({ code: "ext-claude-failed", error })] };
    const reader = createClaudeExtReader(async () => (reads++, list()));
    const halt = reader.start();
    await until("the list was read", () => reads === 1);
    await c.act("uninstall", row());
    await until("the list was read again", () => reads === 2);
    halt();
    expect(told).toMatchObject([{ kind: "error", description: error }]);
  });

  test("options can be cleared, and what the answer leaves to know is told", async () => {
    const { c } = tab();
    answers = {
      getClaudeExtPluginOptions: [{ id: "notes@acme", options: [] }],
      saveClaudeExtPluginOptions: [{ ...OK, note: "notes@acme needs \"API token\" to work. Set it again before you use it." }],
    };
    c.openOptions("notes@acme");
    await settle();
    await c.saveOptions({ team: "red" }, ["apiToken"]);
    expect(called.at(-1)).toEqual(["saveClaudeExtPluginOptions", "notes@acme", { values: { team: "red" }, clear: ["apiToken"] }]);
    expect(told).toMatchObject([{ kind: "warning", duration: Infinity }]);
    expect(told[0]!.description).toContain("Set it again");
  });

  test("options are read when asked for; a refused save keeps the form and says why; a saved one names the accounts that did not take it", async () => {
    const { c } = tab();
    answers = {
      getClaudeExtPluginOptions: [{ id: "notes@acme", options: [] }],
      saveClaudeExtPluginOptions: [new Error("too long"), { ...OK, notSaved: [{ harnessId: "h2", label: "Backup", message: "keychain is locked" }] }],
    };
    c.openOptions("notes@acme");
    await settle();
    expect(c.get().dialog).toMatchObject({ options: { state: "ready" } });
    await c.saveOptions({ apiToken: "x" });
    expect(c.get().dialog).toMatchObject({ error: { message: "too long" } });
    await c.saveOptions({ apiToken: "y" });
    expect(c.get().dialog).toBeNull();
    expect(called.at(-1)).toEqual(["saveClaudeExtPluginOptions", "notes@acme", { values: { apiToken: "y" } }]);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ kind: "warning", duration: Infinity });
    expect(told[0]!.description).toContain("“Backup” (keychain is locked)");
  });

  test("a marketplace that was added empties the field; one that was not says why beside it", async () => {
    const { c, detach } = tab();
    answers = { addClaudeExtMarketplace: [new Error("could not reach it"), { ...OK, name: "acme" }, new Error("no")] };
    c.setSource(" acme/plugins ");
    await c.addMarketplace("acme/plugins", "user", "form");
    expect(c.get()).toMatchObject({ source: " acme/plugins ", addError: { message: "could not reach it" } });
    await c.addMarketplace("acme/plugins", "project", "form");
    expect(c.get()).toMatchObject({ source: "", addError: null });
    expect(called[1]).toEqual(["addClaudeExtMarketplace", { source: "acme/plugins", scope: "project" }]);
    expect(told).toHaveLength(1);
    detach();
    await c.addMarketplace("x", "user", "form");
    expect(told[1]).toMatchObject({ kind: "error", description: "no" });
  });

  test("a marketplace that was not added is told by a toast when no form is drawn, and when a slash command asked", async () => {
    const { c } = tab();
    answers = { addClaudeExtMarketplace: [new Error("one"), new Error("two")] };
    await c.addMarketplace("x", "user", "command");
    formShown = false;
    await c.addMarketplace("x", "user", "form");
    expect(told.map((t) => [t.title, t.description, t.duration])).toEqual([["Couldn't add the marketplace “x”", "one", Infinity], ["Couldn't add the marketplace “x”", "two", Infinity]]);
    expect(c.get().addError).toBeNull();
  });

  test("a slash command's marketplace while another is added: it says that it was not", async () => {
    const { c } = tab();
    answers = { addClaudeExtMarketplace: [{ pending: true, jobId: "j1" }] };
    const first = c.addMarketplace("a", "user", "form");
    await settle();
    await c.addMarketplace("b", "user", "command");
    expect(told).toMatchObject([{ kind: "warning", title: "The marketplace “b” was not added" }]);
    await end("j1", { state: "done", result: { ...OK, name: "a" } });
    await first;
    expect(changes()).toHaveLength(1);
  });

  test("an answer that was lost is not called a failure, whatever was asked", async () => {
    const { c, detach } = tab();
    const lost = new ApiTransitError("failed in transit");
    answers = { getClaudeExtPluginDetails: [{ id: "maps@acme", text: "", source: null }], getClaudeExtPluginOptions: [{ id: "notes@acme", options: [] }] };
    for (const m of ["uninstallClaudeExtPlugin", "removeClaudeExtMarketplace", "addClaudeExtMarketplace", "reloadClaudeExt", "applyClaudeExtChanges", "installClaudeExtPlugin", "saveClaudeExtPluginOptions"]) answers[m] = [lost];
    await c.act("uninstall", row());
    await c.marketplace("remove", "acme");
    await c.addMarketplace("x", "user", "command");
    await c.reload();
    await c.apply("now");
    c.openInstall("maps@acme");
    const installed = c.install("user");
    c.closeDialog();
    await installed;
    c.openOptions("notes@acme");
    const saved = c.saveOptions({ team: "x" });
    detach();
    await saved;
    // Each names what it was about: nobody is left to guess which of several changes it was.
    expect(told.map((t) => t.title)).toEqual([
      "The plugin “notes@acme” may or may not have been uninstalled.",
      "The marketplace “acme” may or may not have been removed.",
      "The marketplace “x” may or may not have been added.",
      "Plugins, skills and MCP servers may or may not have been reloaded.",
      "The waiting changes may or may not have been applied in this session.",
      "The plugin “maps@acme” may or may not have been installed.",
      "The options of “notes@acme” may or may not have been saved.",
    ]);
    // And the changes that were not asked above.
    told = [];
    for (const m of ["updateClaudeExtPlugin", "enableClaudeExtPlugin", "disableClaudeExtPlugin", "updateClaudeExtMarketplace", "applyClaudeExtChanges"]) answers[m] = [lost];
    await c.act("update", row());
    await c.act("enable", row());
    await c.act("disable", row());
    await c.marketplace("update", "acme");
    await c.apply("next-session");
    expect(told.map((t) => t.title)).toEqual([
      "The plugin “notes@acme” may or may not have been updated.",
      "The plugin “notes@acme” may or may not have been switched on.",
      "The plugin “notes@acme” may or may not have been switched off.",
      "The marketplace “acme” may or may not have been updated.",
      "The waiting changes may or may not have been left to the next session.",
    ]);
  });
});

/* ── A change that waits ────────────────────────────────────────────────── */

describe("a change the session did not take", () => {
  /** The overview of the task is read as the window reads it, so the store can say when nothing waits any more. */
  function watched(waiting: () => number): () => void {
    __forTest.setApi({ getClaudeExtOverview: async () => overview({ waitingChanges: waiting() }), getClaudeExtJob: async (_s, id) => jobs[id] ?? { state: "running" } });
    setClaudeExtStreamReady(true);
    return watchClaudeExtOverview("t1");
  }
  const heldNow = () => claudeExtHeldOf(getClaudeExtState(), TASK);

  test("a held reload shows the choice and what it would change, not an error; Apply now and From the next session answer it", async () => {
    const impact = { serversAdded: ["plugin:maps:m"], serversRemoved: [], lspToolChange: null };
    for (const mode of ["now", "next-session"] as const) {
      __forTest.reset();
      let waiting = 0;
      const stop = watched(() => waiting);
      await settle();
      const { c } = tab();
      answers = { reloadClaudeExt: [refusal({ code: "ext-held", error: "held", cacheImpact: impact })], applyClaudeExtChanges: [OK] };
      [called, told] = [[], []];
      waiting = 1;
      await c.reload();
      expect(told).toEqual([]);
      const html = view();
      expect(html).toContain('data-testid="claude-ext-plugins-apply-now"');
      expect(html).toContain('data-testid="claude-ext-plugins-apply-next"');
      expect(html).toContain("Apply now starts the servers “plugin:maps:m”.");
      waiting = 0;
      await c.apply(mode);
      expect(called.at(-1)).toEqual(["applyClaudeExtChanges", mode]);
      await until("the overview says nothing waits", () => heldNow() === null);
      expect(view()).not.toContain("claude-ext-plugins-apply-now");
      expect(told.map((t) => t.kind)).toEqual(["success"]);
      stop();
    }
  });

  test("what Apply now would cost stays when the overview is read again", async () => {
    const impact = { serversAdded: [], serversRemoved: ["github"], lspToolChange: null };
    const { c } = tab();
    answers = { reloadClaudeExt: [refusal({ code: "ext-held", error: "held", cacheImpact: impact })] };
    await c.reload();
    // The overview read after the change counts it; it is another object than the one shown when the change was held.
    expect(view({}, { overview: overview({ waitingChanges: 1 }) })).toContain("Apply now stops the servers “github”.");
    // Two changes wait: the line is about what Apply now does, not about one of them.
    const two = view({}, { overview: overview({ waitingChanges: 2 }) });
    expect(two).toContain("Apply now stops the servers “github”.");
    expect(two).not.toContain("it removes");
  });

  test("what Apply now would cost names the language server tools it changes too", async () => {
    const impact = { serversAdded: [], serversRemoved: [], lspToolChange: "adds the tool LSP\u202e" };
    const { c } = tab();
    answers = { reloadClaudeExt: [refusal({ code: "ext-held", error: "held", cacheImpact: impact })] };
    await c.reload();
    const html = view({}, { overview: overview({ waitingChanges: 1 }) });
    expect(html).toContain("Apply now changes the language server tools: adds the tool LSP\\u202e");
  });

  test("a change that is held shows the same choice at once; the overview takes over when it is read again", async () => {
    const { c } = tab();
    answers = { enableClaudeExtPlugin: [{ ok: true, waiting: 1, held: true }] };
    await c.act("enable", row());
    expect(told[0]!.description).toContain("Apply now");
    expect(heldChanges(overview(), heldNow())).toBe(1);
    expect(heldChanges(overview({ waitingChanges: 3 }), heldNow())).toBe(3);
    expect(heldChanges(overview(), null)).toBe(0);
    expect(heldChanges(null, null)).toBe(0);
  });

  test("applying that fails or is held again leaves the choice there", async () => {
    const { c } = tab();
    answers = { enableClaudeExtPlugin: [{ ok: true, waiting: 1, held: true }], applyClaudeExtChanges: [refusal({ code: "ext-busy", error: "Claude is working." }), { ok: true, waiting: 1, held: true }] };
    await c.act("enable", row());
    await c.apply("now");
    expect(told.at(-1)).toMatchObject({ kind: "error", description: "Claude is working." });
    expect(heldChanges(null, heldNow())).toBe(1);
    await c.apply("now");
    expect(heldChanges(null, heldNow())).toBe(1);
  });

  test("a reload that works, one with errors, and one during a turn", async () => {
    const { c } = tab();
    answers = { reloadClaudeExt: [{ ...OK, errorCount: 0 }, { ...OK, errorCount: 2 }, refusal({ code: "ext-busy", error: "Claude is working. Try again when its turn ends." })] };
    await c.reload();
    await c.reload();
    await c.reload();
    expect(told.map((t) => [t.kind, t.title])).toEqual([["success", "Reloaded plugins, skills and MCP servers"], ["warning", "Reloaded, with 2 errors"], ["error", "Couldn't reload"]]);
    expect(told[2]!.description).toContain("when its turn ends");
  });

  test("what a change leaves to know", () => {
    expect(changeTold(OK)).toEqual({ kind: "success" });
    expect(changeTold({ ok: true, waiting: 1, held: false })).toEqual({ kind: "success", description: "It applies in this session when this turn ends." });
    expect(changeTold({ ...OK, note: "Sign in again\u202e." })).toEqual({ kind: "warning", description: "Sign in again\\u202e." });
  });

  test("an account whose secret values stayed as they were is named with the reason, whether they were to be set or cleared", () => {
    const left = (...labels: string[]) => labels.map((label) => ({ harnessId: label, label, message: "The change was not copied to this account" }));
    expect(changeTold({ ...OK, notSaved: left("Backup") })).toEqual({
      kind: "warning",
      description: "The secret values were not changed on every account: “Backup” (The change was not copied to this account). To change them there too, save the options again.",
    });
    expect(changeTold({ ...OK, notSaved: left("Backup", "Third") }).description).toContain("“Backup” (The change was not copied to this account), “Third” (");
  });

  test("a change the stack's other accounts did not all get says so once, in the core's words when it gave some", async () => {
    const note = "Backup did not get it: it kept its own plugin “notes@acme”.";
    const kept = [{ harnessId: "h2", label: "Backup", kind: "setting" as const, text: "enabledPlugins notes@acme" }];
    expect(changeTold({ ...OK, mirrored: false, kept, note })).toEqual({ kind: "warning", description: note });
    // Without the core's sentence it is still said, with what was kept.
    expect(changeTold({ ...OK, mirrored: false, kept })).toEqual({
      kind: "warning", description: "It was not copied to every account of the stack. Backup kept its own setting enabledPlugins notes@acme.",
    });
    expect(changeTold({ ...OK, mirrored: false })).toEqual({ kind: "warning", description: "It was not copied to every account of the stack." });
    expect(changeTold({ ...OK, mirrored: true })).toEqual({ kind: "success" });
    const { c } = tab();
    answers = { disableClaudeExtPlugin: [{ ...OK, mirrored: false, kept, note }] };
    await c.act("disable", row());
    expect(told).toEqual([{ kind: "warning", title: "Switched off “notes@acme”", description: note, duration: Infinity }]);
  });
});

/* ── Asking first ───────────────────────────────────────────────────────── */

describe("what is asked first", () => {
  function asking(yes: boolean, data: PluginsResponse | null = list()) {
    const asked: ConfirmOptions[] = [];
    const did: unknown[][] = [];
    const record = (name: string) => (...args: unknown[]) => void did.push([name, ...args]);
    const controller = Object.fromEntries(["act", "addMarketplace", "marketplace", "openInstall", "reload", "setSource"].map((n) => [n, record(n)]));
    const ask = pluginsAsk({
      confirm: async (o) => (asked.push(o), yes), controller: controller as never, data, search: record("search"), scrollTo: record("scrollTo"),
    });
    return { ask, asked, did };
  }
  const text = (o: ConfirmOptions): string => renderToStaticMarkup(<>{o.description}</>);

  test("adding a marketplace shows its whole address and adds nothing when it is refused", async () => {
    const source = `https://git.example/\u202e${"a".repeat(200)}`;
    const no = asking(false);
    await no.ask.addMarketplace(source, "project");
    expect(text(no.asked[0]!)).toContain(`https://git.example/\\u202e${"a".repeat(200)}</pre>`);
    expect(text(no.asked[0]!)).toContain("shared settings file");
    expect(no.did).toEqual([]);
    const yes = asking(true);
    await yes.ask.addMarketplace(source, "project");
    expect(yes.did).toEqual([["addMarketplace", source, "project", "form"]]);
  });

  test("uninstalling and removing ask, switching and updating do not", async () => {
    const no = asking(false);
    await no.ask.act("uninstall", row({ scope: "local" }));
    await no.ask.marketplace("remove", "acme");
    expect(no.did).toEqual([]);
    expect(no.asked.map((a) => a.variant)).toEqual(["destructive", "destructive"]);
    expect(text(no.asked[0]!)).toContain("this repository only");
    await no.ask.act("disable", row());
    await no.ask.marketplace("update", "acme");
    expect(no.did.map(([n, verb]) => [n, verb])).toEqual([["act", "disable"], ["marketplace", "update"]]);
    expect(no.asked).toHaveLength(2);
  });

  test("removing a marketplace says what goes with it, here and in other repositories, and which declarations stay", () => {
    const installed = ["a", "b", "c", "d"].map((n) => row({ id: `${n}@acme`, name: n })).concat(row({ id: "z@other", name: "z", marketplace: "other" }));
    const away = [
      { id: "far@acme", marketplace: "acme", scope: "local" as const, folder: "/work/other-repo" },
      { id: "far@far", marketplace: "far", scope: "project" as const, folder: "" },
    ];
    expect(removeMarketplaceText("acme", installed, away, true)).toBe(
      "Every plugin installed from it is uninstalled too, with its saved options, secrets and data. Here: “a”, “b”, “c” and 1 more. For other repositories: “far” in /work/other-repo. It is removed from every place this task sees, this repository’s shared settings file included.",
    );
    // Nothing of it here, but a plugin of another repository: that one is named, never "nothing".
    const far = removeMarketplaceText("far", installed, away, false);
    expect(far).toBe("Every plugin installed from it is uninstalled too, with its saved options, secrets and data. For other repositories: “far” in a repository whose folder Claude Code does not name. If a repository declares it too, remove it from a task in that repository.");
    expect(far).not.toContain("Nothing that is installed");
    expect(removeMarketplaceText("none", installed, away, false)).toBe("Nothing that is installed comes from it. If a repository declares it too, remove it from a task in that repository.");
  });

  test("the question about removing a marketplace names the plugins of other repositories that go with it", async () => {
    const no = asking(false, list({ installed: [], elsewhere: [{ id: "far@acme", marketplace: "acme", scope: "local", folder: "/work/other-repo" }] }));
    await no.ask.marketplace("remove", "acme");
    const said = text(no.asked[0]!);
    expect(said).toContain("“far” in /work/other-repo");
    expect(said).toContain("saved options, secrets and data");
    expect(said).not.toContain("Nothing that is installed comes from it");
  });

  test("only a list read in the task's folder says that the repository's own settings are changed", async () => {
    for (const [project, says] of [["listed", "shared settings file"], ["untrusted", "If a repository declares it too"], ["account", "If a repository declares it too"]] as const) {
      const a = asking(false, list({ context: { ...CONTEXT, project } }));
      await a.ask.marketplace("remove", "acme");
      expect(text(a.asked[0]!)).toContain(says);
    }
  });

  test("a slash command opens a confirmation and does nothing by itself", async () => {
    const a = asking(false);
    await a.ask.take({ kind: "install", argument: "maps" });
    await a.ask.take({ kind: "install", argument: "elsewhere@x" });
    await a.ask.take({ kind: "marketplace-add", argument: "acme/more" });
    await a.ask.take({ kind: "reload" });
    expect(a.did).toEqual([["openInstall", "maps@acme"], ["openInstall", "elsewhere@x"], ["setSource", "acme/more"]]);
    expect(a.asked.map((o) => o.title)).toEqual(["Add this marketplace?", "Reload plugins, skills and MCP servers?"]);
    const yes = asking(true);
    await yes.ask.take({ kind: "reload" });
    expect(yes.did).toEqual([["reload"]]);
  });

  test("a focus goes to the installed row, and to the search when there is none", async () => {
    const a = asking(true);
    await a.ask.take({ kind: "focus", focus: "notes@acme" });
    await a.ask.take({ kind: "focus", focus: "gone@acme" });
    expect(a.did).toEqual([["search", ""], ["scrollTo", row()], ["search", "gone@acme"]]);
  });

  test("a name finds every plugin that has it, once each; an id finds its own", () => {
    const rows = [{ id: "a@x", name: "Alpha" }, { id: "a@y", name: "Other" }, { id: "b@x", name: "Beta" }, { id: "b@x", name: "Beta" }];
    const ids = (asked: string) => findPlugins(rows, asked).map((r) => r.id);
    expect(ids("a@y")).toEqual(["a@y"]);
    expect(ids("A")).toEqual(["a@x", "a@y"]);
    expect(ids("beta")).toEqual(["b@x"]);
    expect(ids("gone")).toEqual([]);
  });

  test("a name that several plugins have is searched for, with the reason, and opens nothing", async () => {
    const two = list({ installed: [row(), row({ id: "notes@other" })], available: [{ id: "maps@acme", name: "Maps", marketplace: "acme" }, { id: "maps@other", name: "Maps", marketplace: "other" }] });
    const a = asking(true, two);
    await a.ask.take({ kind: "install", argument: "maps" });
    await a.ask.take({ kind: "focus", focus: "notes" });
    expect(a.did).toEqual([["search", "maps", expect.stringContaining("More than one plugin is called “maps”")], ["search", "notes", expect.stringContaining("More than one")]]);
    await a.ask.take({ kind: "install", argument: "maps@other" });
    expect(a.did.at(-1)).toEqual(["openInstall", "maps@other"]);
  });

  test("without the list a name alone cannot be told apart, so it opens nothing; a whole id does", async () => {
    const a = asking(true, null);
    await a.ask.take({ kind: "install", argument: "maps" });
    await a.ask.take({ kind: "install", argument: "maps@acme" });
    expect(a.did).toEqual([["search", "maps", expect.stringContaining("The list could not be read")], ["openInstall", "maps@acme"]]);
  });
});

/* ── What each state draws ──────────────────────────────────────────────── */

function view(read: Partial<ClaudeExtReadState<PluginsResponse>> = {}, over: Partial<ViewProps> = {}): string {
  const noop = () => {};
  return renderToStaticMarkup(
    <PluginsView
      scope={TASK} overview={null} read={{ data: list(), error: null, loading: false, ...read }} ext={getClaudeExtState()}
      ui={{ dialog: null, source: "", addError: null }} query="" note={null} onQuery={noop} onReload={noop} onInstall={noop} onAct={noop} onOptions={noop}
      onSource={noop} onAddMarketplace={noop} onMarketplace={noop} onApply={noop} {...over}
    />,
  );
}
const has = (html: string, testId: string): boolean => html.includes(`data-testid="${testId}"`);
const tag = (html: string, testId: string): string => new RegExp(`<[a-z]+[^>]*data-testid="${testId}"[^>]*>`).exec(html)?.[0] ?? "";

describe("what the tab draws", () => {
  test("loading, a failure with the core's message, and a list that could not be read again", () => {
    expect(has(view({ data: null, loading: true }), "claude-ext-plugins-loading")).toBe(true);
    const failed = view({ data: null, error: refusal({ code: "ext-cli-too-old", error: "needs Claude Code 2.1.348 or newer", needs: "2.1.348", version: "2.0.0" }) });
    expect(failed).toContain("needs Claude Code 2.1.348 or newer");
    expect(has(failed, "claude-ext-plugins-retry")).toBe(true);
    expect(has(failed, "claude-ext-plugins-search")).toBe(false);
    const old = view({ error: new Error("no answer") });
    expect(old).toContain("may be old");
    expect(has(old, "claude-ext-plugins-row-notes@acme")).toBe(true);
  });

  test("a row offers what the core says it can do", () => {
    const html = view();
    for (const id of ["options", "update", "uninstall", "switch"]) expect(has(html, `claude-ext-plugins-${id}-notes@acme`)).toBe(true);
    expect(tag(html, "claude-ext-plugins-switch-notes@acme")).toContain('aria-checked="true"');
    const managed = view({ data: list({ installed: [row({ scope: "managed", actions: [] })] }) });
    for (const id of ["options", "update", "uninstall", "switch"]) expect(has(managed, `claude-ext-plugins-${id}-notes@acme`)).toBe(false);
    expect(managed).toContain("It cannot be changed here.");
  });

  test("the same plugin installed in two places is two rows, each with its place", () => {
    const html = view({ data: list({ installed: [row(), row({ scope: "project" })] }) });
    expect(html.match(/data-testid="claude-ext-plugins-row-notes@acme"/g)).toHaveLength(2);
    expect(html).toContain("This repository, shared");
  });

  test("twin rows have controls a reader can tell apart: each name says its place", () => {
    const html = view({ data: list({ installed: [row(), row({ scope: "project" })] }) });
    const names = [...html.matchAll(/aria-label="([^"]+)"/g)].map((m) => m[1]!).filter((n) => /Notes/.test(n));
    expect(names).toEqual([
      "Options of Notes from acme (all my projects)", "Update Notes from acme (all my projects)", "Uninstall Notes from acme (all my projects)", "Use Notes from acme (all my projects)",
      "Options of Notes from acme (shared with the project)", "Update Notes from acme (shared with the project)", "Uninstall Notes from acme (shared with the project)", "Use Notes from acme (shared with the project)",
    ]);
    expect(new Set(names).size).toBe(names.length);
  });

  test("an available plugin's Install names its marketplace: two marketplaces can offer the same name", () => {
    const html = view({ data: list({ available: [{ id: "maps@acme", name: "Maps", marketplace: "acme" }, { id: "maps@other", name: "Maps", marketplace: "other" }] }) });
    const names = [...html.matchAll(/aria-label="(Install [^"]+)"/g)].map((m) => m[1]);
    expect(names).toEqual(["Install Maps from the marketplace acme", "Install Maps from the marketplace other"]);
  });

  test("a plugin installed only for another repository can be found, says so, and can be installed here", () => {
    const elsewhere = [{ id: "far@acme", marketplace: "acme", scope: "local" as const, folder: "/work/other-repo" }];
    const html = view({ data: list({ elsewhere }) }, { query: "far" });
    expect(has(html, "claude-ext-plugins-available-far@acme")).toBe(true);
    expect(html).toContain("Installed for another repository: /work/other-repo");
    expect(has(html, "claude-ext-plugins-install-far@acme")).toBe(true);
    // Listed by the marketplace too: one row, with the same note.
    const both = view({ data: list({ available: [{ id: "far@acme", name: "Far", marketplace: "acme" }], elsewhere: [...elsewhere, { ...elsewhere[0]!, folder: "" }] }) });
    expect(both.match(/data-testid="claude-ext-plugins-available-far@acme"/g)).toHaveLength(1);
    expect(both).toContain("Installed for 2 other repositories");
    expect(catalogOf(list({ elsewhere: [...elsewhere, elsewhere[0]!] })).map((r) => r.id)).toEqual(["maps@acme", "far@acme"]);
  });

  test("during a turn, the sentence about when a change applies is true whether or not it may be held", () => {
    const fresh = view({ data: list({ context: { ...CONTEXT, turnOpen: true, hasConversation: false } }) });
    expect(fresh).toContain("Claude is working. What you change now applies in this session when its turn ends.");
    const talking = view({ data: list({ context: { ...CONTEXT, turnOpen: true, hasConversation: true } }) });
    expect(talking).toContain("unless it changes the tools of this conversation: then you choose when.");
  });

  test("a plugin that is installed is not offered again; one that did not load says why", () => {
    const html = view({ data: list({ installed: [row({ id: "maps@acme", error: "bad manifest" })] }) });
    expect(has(html, "claude-ext-plugins-install-maps@acme")).toBe(false);
    expect(html).toContain("It did not load: bad manifest");
  });

  test("the search is over both lists, in every word", () => {
    const html = view({}, { query: "draws geo" });
    expect(has(html, "claude-ext-plugins-available-maps@acme")).toBe(true);
    expect(has(html, "claude-ext-plugins-row-notes@acme")).toBe(false);
    expect(html).toContain("No installed plugin matches your search.");
    expect(view({}, { query: "takes" })).toContain("No available plugin matches your search.");
    expect(matchesPlugin(row(), "notes maps")).toBe(false);
  });

  test("nothing installed and no marketplace: what to do next", () => {
    const html = view({ data: list({ installed: [], available: [], marketplaces: [] }) });
    expect(html).toContain("No plugin is installed.");
    expect(html).toContain("Add a marketplace below to find plugins.");
  });

  test("a long catalog is shown in parts and says how much is left", () => {
    const available = Array.from({ length: 120 }, (_, i) => ({ id: `p${i}@acme`, name: `P${i}`, marketplace: "acme" }));
    const html = view({ data: list({ available }) });
    expect(html.match(/data-testid="claude-ext-plugins-install-p/g)).toHaveLength(50);
    expect(html).toContain("Show more (70 left)");
  });

  test("while a row changes, its controls wait and it says what happens", () => {
    __forTest.seed({ busy: new Map([["task:t1 uninstall:user:notes@acme", 1]]) });
    const html = view();
    expect(html).toContain("Uninstalling…");
    for (const id of ["options", "update", "uninstall", "switch"]) expect(tag(html, `claude-ext-plugins-${id}-notes@acme`)).toContain('aria-disabled="true"');
  });

  test("a host from an older build: the list, the remedy, and nothing to press", () => {
    const html = view({}, { overview: overview({ supported: false, waitingChanges: 1 }) });
    expect(html).toContain("Restart session to manage.");
    expect(has(html, "claude-ext-plugins-row-notes@acme")).toBe(true);
    expect(html).not.toContain("<button");
  });

  test("during a turn: changes wait, and Apply now says why it cannot be pressed", () => {
    const data = list({ context: { ...CONTEXT, turnOpen: true } });
    const html = view({ data }, { overview: overview({ waitingChanges: 2 }) });
    expect(has(html, "claude-ext-plugins-busy")).toBe(true);
    expect(html).toContain("2 changes wait for you");
    expect(tag(html, "claude-ext-plugins-apply-now")).toContain('aria-disabled="true"');
    expect(tag(html, "claude-ext-plugins-apply-next")).not.toContain('disabled="');
    expect(html).toContain("You can apply this when its turn ends.");
  });

  test("an account has no session to apply anything in", () => {
    __forTest.seed({ held: new Map([["t1", {}]]) });
    const html = view({ data: list({ context: { ...CONTEXT, project: "account", scopes: ["user"], taskId: null } }) }, { scope: { harness: "h1" } });
    expect(has(html, "claude-ext-plugins-held")).toBe(false);
    expect(html).toContain("Open this from a task to see what its repository adds.");
  });

  test("a 200-character name is cut on screen with the whole one in the tooltip, and hides nothing", () => {
    const id = `${"n".repeat(200)}\u202e@acme`;
    const html = view({ data: list({ installed: [row({ id, name: id })] }) });
    expect(html).toContain(`title="${"n".repeat(200)}\\u202e@acme"`);
    expect(html).toMatch(/<p class="truncate[^"]*" title="n{200}/);
    // The test id is the id itself.
    expect(html.replace(/ (?:id|data-testid)="[^"]*"/g, "")).not.toContain("\u202e");
  });

  test("the tab itself draws the list the store has", () => {
    __forTest.seedRead(TASK, "plugins", { data: list() });
    const html = renderToStaticMarkup(<PluginsTab scope={TASK} overview={overview()} intent={null} onIntentDone={() => {}} />);
    expect(has(html, "claude-ext-plugins-row-notes@acme")).toBe(true);
  });
});

/* ── The mounted tab ────────────────────────────────────────────────────── */

describe("the mounted tab", () => {
  let listed: PluginsResponse | Error;
  /** While set, a read of the list waits for it. */
  let hold: Promise<void> | null;
  let screen: Screen | null;
  let restore: (() => void)[];
  /** What the dialogs are portaled into. */
  let body: HostNode;
  let focused: string[];

  beforeEach(() => {
    [listed, hold, screen, focused] = [list(), null, null, []];
    [confirms.asked.length, confirms.answer] = [0, true];
    restore = [fakeToasts()];
    // The real `Dialog` and `createPortal` need this much of a page.
    body = Object.assign({ type: "body", props: {}, children: [] }, { nodeType: 1, style: { overflow: "" } });
    const page = Object.getOwnPropertyDescriptor(globalThis, "document");
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: {
        body, activeElement: null, addEventListener() {}, removeEventListener() {}, contains: () => false,
        getElementById: (id: string) => ({ scrollIntoView() {}, focus: () => void focused.push(id) }),
      },
    });
    restore.push(() => (page ? Object.defineProperty(globalThis, "document", page) : Reflect.deleteProperty(globalThis, "document")));
    const methods = realApi as unknown as Record<string, unknown>;
    const put = (name: string, fn: unknown) => {
      const was = methods[name];
      methods[name] = fn;
      restore.push(() => void (methods[name] = was));
    };
    put("listClaudeExtPlugins", async () => {
      if (hold) await hold;
      if (listed instanceof Error) throw listed;
      return structuredClone(listed);
    });
    for (const name of [
      "installClaudeExtPlugin", "getClaudeExtPluginDetails", "updateClaudeExtPlugin", "enableClaudeExtPlugin", "disableClaudeExtPlugin", "uninstallClaudeExtPlugin",
      "getClaudeExtPluginOptions", "saveClaudeExtPluginOptions", "addClaudeExtMarketplace", "removeClaudeExtMarketplace", "updateClaudeExtMarketplace", "reloadClaudeExt", "applyClaudeExtChanges",
    ] as const) put(name, api[name]);
  });
  afterEach(async () => {
    await screen?.unmount();
    for (const undo of restore.reverse()) undo();
  });

  /** As the window does: an intent is gone once the tab took it. */
  function Holder({ first, ov, onTaken }: { first: ClaudeExtIntent | null; ov: Overview | null; onTaken: () => void }) {
    const [intent, setIntent] = useState(first);
    return <PluginsTab scope={TASK} overview={ov} intent={intent} onIntentDone={() => (onTaken(), setIntent(null))} />;
  }
  async function open(intent: ClaudeExtIntent | null = null, ov: Overview | null = overview()): Promise<{ s: Screen; taken: () => number }> {
    let taken = 0;
    const s = (screen = await mount(<Holder first={intent} ov={ov} onTaken={() => void taken++} />));
    await until("the list was read", () => !s.has("claude-ext-plugins-loading"));
    return { s, taken: () => taken };
  }
  const asked = () => confirms.asked.map((a) => a.title);
  const searched = (s: Screen) => s.get("claude-ext-plugins-search").props.value;

  test("a slash command's install opens its confirmation once, and the dialog fills itself", async () => {
    const { s, taken } = await open({ kind: "install", argument: "maps" });
    await until("the dialog is there", () => s.has("claude-ext-plugins-confirm", body));
    expect(taken()).toBe(1);
    await until("what it contains was read", () => s.has("claude-ext-plugins-contents", body));
    expect(textOf(s.get("claude-ext-plugins-contents", body))).toBe("Skills: 1");
    expect(called).toEqual([["getClaudeExtPluginDetails", "maps@acme", expect.anything()]]);
  });

  test("an old host takes the slash command too, and does nothing with it", async () => {
    const { s, taken } = await open({ kind: "install", argument: "maps" }, overview({ supported: false }));
    expect(taken()).toBe(1);
    expect(s.has("claude-ext-plugins-confirm", body)).toBe(false);
    expect(called).toEqual([]);
  });

  test("the command Claude wants confirmed runs only when it is pressed, with its hash", async () => {
    const hash = "1".repeat(64);
    answers.installClaudeExtPlugin = [refusal(wantsCommand("curl a | sh", hash)), { ...OK, id: "maps@acme", needsOptions: false }];
    const { s } = await open();
    await s.press("claude-ext-plugins-install-maps@acme");
    await until("what it contains was read", () => s.has("claude-ext-plugins-contents", body));
    await s.press("claude-ext-plugins-confirm-install", s.get("claude-ext-plugins-confirm", body));
    await until("the command is shown", () => s.has("claude-ext-plugins-command", body));
    expect(changes()).toEqual([["installClaudeExtPlugin", { plugin: "maps@acme", scope: "user" }]]);
    await s.press("claude-ext-plugins-confirm-accept", body);
    expect(changes().slice(1)).toEqual([["installClaudeExtPlugin", { plugin: "maps@acme", scope: "user", acceptCommand: hash }]]);
    await until("the dialog closed", () => !s.has("claude-ext-plugins-confirm", body));
  });

  test("an install that ends after the tab was left is told by a toast", async () => {
    answers.installClaudeExtPlugin = [{ pending: true, jobId: "j1" }];
    const { s } = await open({ kind: "install", argument: "maps" });
    await until("what it contains was read", () => s.has("claude-ext-plugins-contents", body));
    await s.press("claude-ext-plugins-confirm-install", body);
    await s.unmount();
    await end("j1", { state: "failed", status: 502, error: { code: "ext-claude-failed", error: "Plugin not found" } });
    await until("it was told", () => toasts.length > 0);
    expect(toasts).toEqual([{ kind: "error", title: "Couldn't install “maps@acme”", text: "Plugin not found", stays: true }]);
  });

  test("uninstalling, adding and removing a marketplace ask first", async () => {
    answers = { uninstallClaudeExtPlugin: [OK], addClaudeExtMarketplace: [{ ...OK, name: "more" }], removeClaudeExtMarketplace: [OK] };
    const { s } = await open();
    const pressAll = async () => {
      await s.press("claude-ext-plugins-uninstall-notes@acme");
      await s.type("claude-ext-plugins-marketplace-source", "acme/more");
      await s.press("claude-ext-plugins-marketplace-add");
      await s.press("claude-ext-plugins-marketplace-remove-acme");
    };
    const questions = ["Uninstall “Notes”?", "Add this marketplace?", "Remove the marketplace “acme”?"];
    confirms.answer = false;
    await pressAll();
    expect(asked()).toEqual(questions);
    expect(changes()).toEqual([]);
    confirms.answer = true;
    await pressAll();
    await until("all were told", () => toasts.length === 3);
    expect(asked()).toEqual([...questions, ...questions]);
    expect(changes()).toEqual([
      ["uninstallClaudeExtPlugin", "notes@acme", { scope: "user" }], ["addClaudeExtMarketplace", { source: "acme/more", scope: "user" }], ["removeClaudeExtMarketplace", "acme"],
    ]);
  });

  test("a marketplace that was not added: beside the field for the form; a toast for a slash command, with a list or without one", async () => {
    const no = () => [new Error("could not reach it")];
    const told = { kind: "error", title: "Couldn't add the marketplace “acme/more”", text: "could not reach it", stays: true } as const;
    answers.addClaudeExtMarketplace = no();
    const form = (await open()).s;
    await form.type("claude-ext-plugins-marketplace-source", "acme/more");
    await form.press("claude-ext-plugins-marketplace-add");
    await until("the form says why", () => form.text().includes("It was not added. could not reach it"));
    expect(toasts).toEqual([]);
    await form.unmount();

    answers.addClaudeExtMarketplace = no();
    const withList = (await open({ kind: "marketplace-add", argument: "acme/more" })).s;
    await until("it was told", () => toasts.length === 1);
    expect(toasts).toEqual([told]);
    await withList.unmount();

    __forTest.reset();
    toasts.length = 0;
    listed = new Error("no list");
    answers.addClaudeExtMarketplace = no();
    const without = (await open({ kind: "marketplace-add", argument: "acme/more" })).s;
    await until("it was told", () => toasts.length === 1);
    expect(without.has("claude-ext-plugins-marketplaces")).toBe(false);
    expect(toasts).toEqual([told]);
  });

  test("an install by a name two marketplaces have: both are listed with the reason, until something else is searched", async () => {
    listed = list({ available: [{ id: "maps@acme", name: "Maps", marketplace: "acme" }, { id: "maps@other", name: "Maps", marketplace: "other" }, { id: "x@acme", name: "X", marketplace: "acme" }] });
    const { s } = await open({ kind: "install", argument: "maps" });
    await until("it says why", () => s.has("claude-ext-plugins-note"));
    expect(textOf(s.get("claude-ext-plugins-note"))).toContain("More than one plugin is called “maps”");
    expect(searched(s)).toBe("maps");
    expect(["maps@acme", "maps@other", "x@acme"].map((id) => s.has(`claude-ext-plugins-install-${id}`))).toEqual([true, true, false]);
    expect(s.has("claude-ext-plugins-confirm", body)).toBe(false);
    expect(called).toEqual([]);
    await s.type("claude-ext-plugins-search", "x");
    expect(s.has("claude-ext-plugins-note")).toBe(false);
  });

  test("a switched row waits, its switch blocked, until the list was read again", async () => {
    answers = { enableClaudeExtPlugin: [OK] };
    listed = list({ installed: [row({ enabled: false, actions: ["enable", "options"] })] });
    const { s } = await open();
    let release!: () => void;
    hold = new Promise<void>((resolve) => void (release = resolve));
    await s.press("claude-ext-plugins-switch-notes@acme");
    await until("it was switched", () => changes().length === 1 && toasts.length === 1);
    const switched = () => s.get("claude-ext-plugins-switch-notes@acme");
    expect(switched().props["aria-disabled"]).toBe(true);
    expect(switched().props["aria-checked"]).toBe(false);
    expect(s.text()).toContain("Switching on…");
    listed = list({ installed: [row({ enabled: true })] });
    release();
    await until("the list says it is on", () => switched().props["aria-checked"] === true);
    expect(switched().props["aria-disabled"]).toBeUndefined();
    expect(s.text()).not.toContain("Switching on…");
  });

  test("a plugin installed for another repository is found by the focus of a slash command", async () => {
    listed = list({ elsewhere: [{ id: "far@acme", marketplace: "acme", scope: "project", folder: "/work/other-repo" }] });
    const { s } = await open({ kind: "focus", focus: "far" });
    await until("it is searched for", () => searched(s) === "far");
    expect(s.has("claude-ext-plugins-available-far@acme")).toBe(true);
    expect(textOf(s.get("claude-ext-plugins-elsewhere-far@acme"))).toBe("Installed for another repository: /work/other-repo");
  });

  test("a focus moves to the plugin's row", async () => {
    await open({ kind: "focus", focus: "notes" });
    await until("the row has the focus", () => focused.length > 0);
    expect(focused).toEqual(["claude-ext-plugin-user-notes@acme"]);
  });

  test("a held change is answered from its notice, and options are saved from their form", async () => {
    answers = {
      applyClaudeExtChanges: [OK], saveClaudeExtPluginOptions: [OK],
      getClaudeExtPluginOptions: [{ id: "notes@acme", options: [{ key: "team", label: "Team", type: "string", sensitive: false, configured: false, required: false }] }],
    };
    const { s } = await open(null, overview({ waitingChanges: 1 }));
    await s.press("claude-ext-plugins-apply-next");
    expect(changes()).toEqual([["applyClaudeExtChanges", "next-session"]]);
    await s.press("claude-ext-plugins-options-notes@acme");
    await until("the options were read", () => s.has("claude-ext-plugins-option-team", body));
    (s.get("claude-ext-plugins-option-team", body).props.onChange as (e: object) => void)({ target: { value: "red" } });
    await until("it can be saved", () => s.get("claude-ext-plugins-options-save", body).props["aria-disabled"] === undefined);
    (s.get("claude-ext-plugins-options", body).props.onSubmit as (e: object) => void)({ preventDefault() {} });
    await until("it was saved", () => !s.has("claude-ext-plugins-options", body));
    expect(changes().at(-1)).toEqual(["saveClaudeExtPluginOptions", "notes@acme", { values: { team: "red" } }]);
  });
});
