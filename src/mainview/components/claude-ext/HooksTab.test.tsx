/** The Hooks tab: what each state draws, and what adding, changing and removing a hook sends. The tab's hooks run on ink's renderer. */
import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test";
import { Text } from "ink";
import { render } from "ink-testing-library";
import { createElement, isValidElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { EXT_MASK, extErrorStatus, type ExtContext, type ExtErrorBody, type ExtSettingsResult, type HookEntry, type HookRow, type HooksResponse, type Overview } from "../../../shared/claude-ext.ts";
import type { ConfirmOptions } from "../ui/confirm.tsx";
import { api, ClaudeExtApiError } from "../../lib/api.ts";
import { ApiTransitError } from "../../lib/net-retry.ts";
import { __forTest, type ClaudeExtReadState } from "../../lib/claude-ext-store.ts";
import { HookForm, type HookFormProps } from "./HookForm.tsx";
import { hooksByEvent, HooksPanel, HooksView, type HooksViewProps } from "./HooksTab.tsx";

const SCOPE = { task: "t1" };
const context: ExtContext = {
  harnessId: "h1", harnessLabel: "Work", email: null, taskId: "t1", answeredBy: "live", project: "listed", scopes: ["user", "local"],
  turnOpen: false, hasConversation: false, claudeVersion: "2.1.350", stack: null,
};
const hook = (over: Partial<HookRow> = {}): HookRow => ({
  event: "PreToolUse", matcher: "Bash", config: { type: "command", command: "./check.sh" }, source: "local", sourceLabel: "Only me, this repository",
  path: "/repo/.claude/settings.local.json", type: "command", text: "./check.sh", actions: ["edit", "remove"], ...over,
});
const PLUGIN = hook({ source: "plugin", sourceLabel: "Plugin example", path: null, actions: [], event: "Stop", matcher: "", text: "notify" });
const data = (over: Partial<HooksResponse> = {}): HooksResponse => ({
  context, hooks: [hook()], allDisabled: false, policyOnly: null, problems: [],
  events: [{ name: "PreToolUse", summary: "Before a tool runs", supportsMatcher: true }, { name: "Stop", summary: "", supportsMatcher: false }], ...over,
});
const stored = (over: Partial<ExtSettingsResult> = {}): ExtSettingsResult => ({
  ok: true, waiting: 0, held: false, changed: true, backupId: "b1", path: "/repo/.claude/settings.local.json", mirrored: true, writeAccount: null, ...over,
});
const refusal = (body: ExtErrorBody) => new ClaudeExtApiError(body.error, extErrorStatus(body.code), body);
const ENTRY: HookEntry = { event: "Stop", matcher: "", config: { type: "command", command: "say done" } };
const has = (markup: string, testId: string) => markup.includes(`data-testid="${testId}"`);

beforeEach(() => __forTest.reset());
afterEach(() => __forTest.reset());

describe("what the tab draws", () => {
  function tab(read: Partial<ClaudeExtReadState<HooksResponse>>, overview: Partial<Overview> | null = null): string {
    __forTest.seedRead(SCOPE, "hooks", read);
    return renderToStaticMarkup(<HooksPanel scope={SCOPE} overview={overview as Overview | null} intent={null} onIntentDone={() => {}} confirm={async () => true} />);
  }

  test("loading, a failure with the core's words, and no hooks", () => {
    expect(has(tab({ loading: true }), "claude-ext-hooks-loading")).toBe(true);
    expect(tab({ error: new Error("the core is gone") })).toContain("the core is gone");
    expect(has(tab({ data: data({ hooks: [] }) }), "claude-ext-hooks-empty")).toBe(true);
    expect(has(tab({ data: data() }), "claude-ext-hooks-empty")).toBe(false);
  });

  test("each hook by its event, with its matcher and file; a plugin's has no buttons", () => {
    const markup = tab({ data: data({ hooks: [PLUGIN, hook()] }) });
    const rows = markup.split('data-testid="claude-ext-hooks-row"').slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("./check.sh");
    expect(rows[0]).toMatch(/matches <span[^>]*>Bash</);
    expect(rows[0]).toContain("Only me, this repository · /repo/.claude/settings.local.json");
    for (const id of ["claude-ext-hooks-row-edit", "claude-ext-hooks-row-remove"]) {
      expect(has(rows[0]!, id)).toBe(true);
      expect(has(rows[1]!, id)).toBe(false);
    }
    expect(rows[1]).toContain("Plugin example");
    expect(has(rows[1]!, "claude-ext-hooks-row-read-only")).toBe(true);
  });

  test("events come in the catalog's order, one it does not have last", () => {
    const hooks = [hook({ event: "Unlisted" }), hook({ event: "Stop" }), hook(), hook({ event: "Stop", text: "b" })];
    expect(hooksByEvent(data({ hooks })).map((g) => [g.event, g.rows.length])).toEqual([["PreToolUse", 1], ["Stop", 2], ["Unlisted", 1]]);
  });

  test("why hooks do not run: switched off, or a policy, in one line each", () => {
    const plain = tab({ data: data() });
    expect(has(plain, "claude-ext-hooks-policy") || has(plain, "claude-ext-hooks-all-disabled")).toBe(false);
    expect(has(tab({ data: data({ allDisabled: true }) }), "claude-ext-hooks-all-disabled")).toBe(true);
    const line = (policyOnly: "managed" | "plugins") => /data-testid="claude-ext-hooks-policy"[^>]*>.*?<\/div>/.exec(tab({ data: data({ policyOnly }) }))![0];
    expect(line("managed")).toContain("keeps them from running");
    expect(line("managed")).not.toContain("plugins run");
    expect(line("plugins")).toContain("plugins run");
  });

  test("a session from an older build: the list stays, and nothing can be changed", () => {
    const markup = tab({ data: data() }, { supported: false });
    expect(markup).toContain("Restart session to manage hooks");
    for (const id of ["add", "row-edit", "row-remove"]) expect(has(markup, `claude-ext-hooks-${id}`)).toBe(false);
    expect(has(markup, "claude-ext-hooks-row")).toBe(true);
  });

  test("a long command is cut, with all of it in the title", () => {
    const text = "x".repeat(300);
    expect(tab({ data: data({ hooks: [hook({ text })] }) })).toMatch(new RegExp(`<p class="truncate[^"]*" title="${text}">`));
  });

  test("while a form is open the Edit buttons give the reason they wait", () => {
    const view = (formFor: HooksViewProps["formFor"]) => renderToStaticMarkup(
      <HooksView data={data()} editable formFor={formFor} form={<i>the form</i>} busy={() => false} onToggleAdd={() => {}} onEdit={() => {}} onRemove={() => {}} />,
    );
    const edit = (markup: string) => /<button[^>]*data-testid="claude-ext-hooks-row-edit"[^>]*>/.exec(markup)![0];
    expect(edit(view({ original: null }))).toContain('title="Save or cancel the open form first"');
    expect(edit(view(null))).not.toContain("aria-disabled=");
    expect(view(null)).not.toContain("the form");
  });
});

describe("the tab at work", () => {
  const spies: Mock<(...a: never[]) => unknown>[] = [];
  let said: string[] = [];
  let sent: unknown[][] = [];
  let asked: ConfirmOptions[] = [];
  let answer = true;
  const realDocument = (globalThis as { document?: unknown }).document;
  beforeEach(() => {
    said = [];
    sent = [];
    asked = [];
    answer = true;
    (globalThis as { document?: unknown }).document = { activeElement: null, body: {} };
    for (const name of ["addClaudeExtHook", "updateClaudeExtHook", "removeClaudeExtHook"] as const) {
      spies.push(spyOn(api, name).mockImplementation((async (_scope: unknown, body: unknown) => (sent.push([name, body]), stored())) as never) as never);
    }
    spies.push(spyOn(toast, "success").mockImplementation(((title: string, opts: { action?: { label: string } }) => said.push(`${title} [${opts?.action?.label}]`)) as never) as never);
  });
  afterEach(() => {
    for (const s of spies.splice(0)) s.mockRestore();
    if (realDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = realDocument;
  });

  async function until(what: () => unknown): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (!what()) {
      if (Date.now() > deadline) throw new Error(`never happened: ${what}`);
      await new Promise((r) => setTimeout(r, 1));
    }
  }
  function find<P>(node: unknown, type: unknown): ReactElement<P> | null {
    if (Array.isArray(node)) return node.reduce<ReactElement<P> | null>((hit, n) => hit ?? find<P>(n, type), null);
    if (!isValidElement(node)) return null;
    if (node.type === type) return node as ReactElement<P>;
    return Object.values(node.props as Record<string, unknown>).reduce<ReactElement<P> | null>((hit, v) => hit ?? find<P>(v, type), null);
  }
  async function mount(list: HooksResponse) {
    spies.push(spyOn(api, "listClaudeExtHooks").mockImplementation((async () => list) as never) as never);
    let tree: ReactElement | null = null;
    function Probe() {
      tree = HooksPanel({ scope: SCOPE, overview: null, intent: null, onIntentDone: () => {}, confirm: async (opts) => (asked.push(opts), answer) });
      return createElement(Text, null, "tab");
    }
    const screen = render(createElement(Probe));
    const view = () => find<HooksViewProps>(tree, HooksView)!.props;
    await until(() => find(tree, HooksView));
    return { unmount: screen.unmount, view, form: () => find<HookFormProps>(view().form, HookForm)?.props ?? null };
  }
  const opener = { focus() {} } as unknown as HTMLElement;

  test("a hook is added only after a yes to a confirmation that shows what it runs", async () => {
    const t = await mount(data());
    t.view().onToggleAdd(opener);
    await until(t.form);
    expect(t.form()).toMatchObject({ original: null, allowed: ["user", "local"] });
    answer = false;
    // Another command, so that one sent after a no is told from the one that is sent after the yes.
    t.form()!.onSubmit({ ...ENTRY, config: { type: "command", command: "declined" } }, "local");
    await until(() => asked.length === 1);
    expect(renderToStaticMarkup(<>{asked[0]!.description}</>)).toContain("declined");
    answer = true;
    t.form()!.onSubmit(ENTRY, "local");
    await until(() => said.length === 1 && t.form() === null);
    expect(sent).toEqual([["addClaudeExtHook", { ...ENTRY, scope: "local" }]]);
    expect(said).toEqual(["Hook added [Undo]"]);
    t.unmount();
  });

  test("a change names the hook as it was shown, masks included, and the file it is in", async () => {
    const original = hook({ source: "local-worktree", type: "http", config: { type: "http", url: "https://example.com", headers: { Authorization: EXT_MASK } } });
    const t = await mount(data({ hooks: [original] }));
    t.view().onEdit(original, opener);
    await until(t.form);
    t.form()!.onSubmit(ENTRY, "user");
    await until(() => said.length === 1);
    expect(asked).toHaveLength(1);
    expect(sent).toEqual([["updateClaudeExtHook", { source: "local-worktree", expect: { event: "PreToolUse", matcher: "Bash", config: original.config }, next: ENTRY }]]);
    expect(said).toEqual(["Hook saved [Undo]"]);
    t.unmount();
  });

  test("a hook that changed underneath: the reason is in the form, which stays open", async () => {
    spies.push(spyOn(api, "updateClaudeExtHook").mockImplementation((async () => { throw refusal({ error: "That hook is not what the file holds now.", code: "ext-changed" }); }) as never) as never);
    const t = await mount(data());
    t.view().onEdit(hook(), opener);
    await until(t.form);
    t.form()!.onSubmit(ENTRY, "user");
    await until(() => t.form()!.error);
    expect(renderToStaticMarkup(<>{t.form()!.error}</>)).toContain("That hook is not what the file holds now.");
    expect(said).toEqual([]);
    t.unmount();
  });

  test("the hook that is sent is exactly the one that was shown", async () => {
    const command = `first  line\n${"x".repeat(700)}\nlast`;
    const entry: HookEntry = { event: "Stop", matcher: "", config: { type: "command", command, timeout: 5 } };
    const t = await mount(data());
    t.view().onToggleAdd(opener);
    await until(t.form);
    t.form()!.onSubmit(entry, "local");
    await until(() => said.length === 1);
    const shown = [...renderToStaticMarkup(<>{asked[0]!.description}</>).matchAll(/<pre[^>]*>([^<]*)</g)].map((m) => m[1]!.replaceAll("&quot;", '"'));
    const config = (sent[0]![1] as HookEntry).config;
    expect(shown[0]).toBe(config.command as string);
    expect({ type: "command", command: shown[0], ...(JSON.parse(shown[1]!) as object) }).toEqual(config as never);
    t.unmount();
  });

  test("a lost answer is not called a change that was not made", async () => {
    spies.push(spyOn(api, "addClaudeExtHook").mockImplementation((async () => { throw new ApiTransitError("lost"); }) as never) as never);
    const t = await mount(data());
    t.view().onToggleAdd(opener);
    await until(t.form);
    t.form()!.onSubmit(ENTRY, "local");
    await until(() => t.form()!.error);
    const markup = renderToStaticMarkup(<>{t.form()!.error}</>);
    expect(markup).toContain("Agetor does not know whether this was done");
    expect(markup).not.toContain("were not changed");
    t.unmount();
  });

  test("a hook is removed at once, with an Undo; a plugin's never", async () => {
    const t = await mount(data({ hooks: [PLUGIN, hook()] }));
    t.view().onRemove(PLUGIN);
    t.view().onRemove(hook());
    await until(() => said.length === 1);
    expect(asked).toEqual([]);
    expect(sent).toEqual([["removeClaudeExtHook", { source: "local", expect: { event: "PreToolUse", matcher: "Bash", config: hook().config } }]]);
    expect(said).toEqual(["Hook removed [Undo]"]);
    t.unmount();
  });
});
