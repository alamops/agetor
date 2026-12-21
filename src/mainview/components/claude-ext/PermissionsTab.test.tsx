/** The Permissions tab: what each state draws, and what its buttons do. The tab's own hooks run on ink's renderer (no DOM). */
import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test";
import { Text } from "ink";
import { render } from "ink-testing-library";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { extErrorStatus, type ExtContext, type ExtErrorBody, type ExtSettingsResult, type FolderRow, type Overview, type RuleRow, type RulesResponse } from "../../../shared/claude-ext.ts";
import { api, ClaudeExtApiError } from "../../lib/api.ts";
import { ApiTransitError } from "../../lib/net-retry.ts";
import { __forTest, answerClaudeExtReplace, getClaudeExtState, type ClaudeExtIntent, type ClaudeExtReadState } from "../../lib/claude-ext-store.ts";
import { PROJECT_ACCESS_NOTE } from "../../lib/claude-ext-view.ts";
import {
  changeNotice,
  LINKED_REASON,
  makeSettingsChange,
  PermissionsTab,
  PermissionsView,
  placeFailure,
  ruleRemoveKey,
  SettingsFailureNotice,
  stableKeys,
  type PermissionsTabProps,
  type PermissionsViewProps,
  type SettingsPorts,
} from "./PermissionsTab.tsx";
import { FolderForm, RuleForm } from "./RuleForm.tsx";

const SCOPE = { task: "t1" };
const context = (over: Partial<ExtContext> = {}): ExtContext => ({
  harnessId: "h1", harnessLabel: "Work", email: null, taskId: "t1", answeredBy: "live", project: "listed", scopes: ["user", "local", "project"],
  turnOpen: false, hasConversation: false, claudeVersion: "2.1.350", stack: null, ...over,
});
const rule = (over: Partial<RuleRow> = {}): RuleRow => ({
  behavior: "allow", rule: "Bash(npm test *)", source: "user", sourceLabel: "All my projects", path: "/acct/settings.json", actions: ["remove"], ...over,
});
const folder = (over: Partial<FolderRow> = {}): FolderRow => ({
  folder: "/srv/data", source: "project", sourceLabel: "Shared with the project", path: "/repo/.claude/settings.json", actions: ["remove"], ...over,
});
const data = (over: Partial<RulesResponse> = {}): RulesResponse => ({ context: context(), rules: [rule()], folders: [folder()], managedOnly: false, problems: [], ...over });
const stored = (over: Partial<ExtSettingsResult> = {}): ExtSettingsResult => ({
  ok: true, waiting: 0, held: false, changed: true, backupId: "b1", path: "/acct/settings.json", mirrored: true, writeAccount: "h1", ...over,
});
const refusal = (body: ExtErrorBody) => new ClaudeExtApiError(body.error, extErrorStatus(body.code), body);
const UNPARSABLE = refusal({ error: "Agetor did not change /acct/settings.json: it is not valid JSON.", code: "ext-settings-unparsable", path: "/acct/settings.json" });
/** Nobody knows whether these were done. */
const LOST = [new ApiTransitError("lost"), refusal({ error: "The answer did not come.", code: "ext-not-confirmed" })];
const words = (opts: { description?: ReactNode }) => renderToStaticMarkup(<>{opts.description}</>);
const overview = (over: Partial<Overview> = {}): Overview => ({
  session: "live", supported: true, pending: [], attention: [], asks: [], quiet: 0, waitingChanges: 0, restart: null, strict: null, holdOff: false, violations: [], ...over,
});

const has = (markup: string, testId: string) => markup.includes(`data-testid="${testId}"`);
const count = (markup: string, testId: string) => markup.split(`data-testid="${testId}"`).length - 1;

/** The first element of a type, anywhere in a tree of elements, props included. */
function find<P>(node: unknown, type: unknown): ReactElement<P> | null {
  if (Array.isArray(node)) {
    for (const n of node) {
      const hit = find<P>(n, type);
      if (hit) return hit;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  if (node.type === type) return node as ReactElement<P>;
  for (const value of Object.values(node.props as Record<string, unknown>)) {
    const hit = find<P>(value, type);
    if (hit) return hit;
  }
  return null;
}

async function until(what: () => unknown): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!what()) {
    if (Date.now() > deadline) throw new Error(`never happened: ${what}`);
    await new Promise((r) => setTimeout(r, 1));
  }
}

beforeEach(() => __forTest.reset());
afterEach(() => __forTest.reset());

describe("what the tab draws", () => {
  function tab(read: Partial<ClaudeExtReadState<RulesResponse>>, over: Partial<PermissionsTabProps> = {}): string {
    __forTest.seedRead(SCOPE, "permissions", read);
    return renderToStaticMarkup(<PermissionsTab scope={SCOPE} overview={null} intent={null} onIntentDone={() => {}} {...over} />);
  }

  test("loading, then a failure with the core's words and a way to try again", () => {
    const loading = tab({ loading: true });
    expect(has(loading, "claude-ext-permissions-loading")).toBe(true);
    expect(has(loading, "claude-ext-permissions-add-rule")).toBe(false);
    const failed = tab({ error: refusal({ error: "That task no longer exists", code: "not-found" }) });
    expect(failed).toContain("That task no longer exists");
    expect(has(failed, "claude-ext-permissions-retry")).toBe(true);
    expect(failed).not.toContain("This list may be old");
  });

  test("a list that could not be read again stays, and says it may be old", () => {
    const markup = tab({ data: data(), error: new Error("no answer") });
    expect(markup).toContain("This list may be old: no answer");
    expect(has(markup, "claude-ext-permissions-rule")).toBe(true);
  });

  test("rules by what they do, in the order allow, ask, deny, each with its file", () => {
    const markup = tab({ data: data({ rules: [
      rule({ behavior: "deny", rule: "Bash(rm *)", path: "/repo/.claude/settings.local.json", sourceLabel: "Only me, this repository", source: "local" }),
      rule({ behavior: "allow", rule: "Edit" }),
      rule({ behavior: "ask", rule: "WebFetch", description: "Any address" }),
    ] }) });
    const groups = markup.split('data-testid="claude-ext-permissions-group-').slice(1);
    expect(groups.map((g) => g.slice(0, g.indexOf('"')))).toEqual(["allow", "ask", "deny"]);
    expect(groups.map((g) => /data-rule="([^"]+)"/.exec(g)![1])).toEqual(["Edit", "WebFetch", "Bash(rm *)"]);
    expect(groups[1]).toContain("Any address");
    expect(groups[0]).toContain("All my projects · /acct/settings.json");
    expect(groups[2]).toContain("Only me, this repository · /repo/.claude/settings.local.json");
  });

  test("a row without the remove action has no Remove button and says it is read-only", () => {
    const markup = tab({ data: data({ rules: [rule({ source: "managed", sourceLabel: "Managed by your organization", path: null, actions: [] })], folders: [folder({ actions: [] })] }) });
    expect(count(markup, "claude-ext-permissions-rule-read-only")).toBe(1);
    expect(count(markup, "claude-ext-permissions-folder-read-only")).toBe(1);
    expect(markup).not.toContain("-remove\"");
    const own = tab({ data: data() });
    expect(count(own, "claude-ext-permissions-rule-remove")).toBe(1);
    expect(count(own, "claude-ext-permissions-folder-remove")).toBe(1);
    expect(own).toContain('aria-label="Remove the allow rule Bash(npm test *) from All my projects"');
  });

  test("no rules and no folders", () => {
    const markup = tab({ data: data({ rules: [], folders: [] }) });
    expect(has(markup, "claude-ext-permissions-rules-empty")).toBe(true);
    expect(has(markup, "claude-ext-permissions-folders-empty")).toBe(true);
    expect(has(markup, "claude-ext-permissions-add-rule")).toBe(true);
  });

  test("a session from an older build: the list stays, and nothing can be changed", () => {
    const markup = tab({ data: data() }, { overview: overview({ supported: false }) });
    expect(markup).toContain("Restart session to manage rules and folders");
    expect(has(markup, "claude-ext-permissions-rule")).toBe(true);
    for (const id of ["add-rule", "add-folder", "rule-remove", "folder-remove"]) expect(has(markup, `claude-ext-permissions-${id}`)).toBe(false);
    expect(has(tab({ data: data() }, { overview: overview() }), "claude-ext-permissions-unsupported")).toBe(false);
  });

  test("the notes: no repository here, only the files answered, managed rules only", () => {
    const plain = tab({ data: data() });
    for (const id of ["access", "files-only", "managed-only"]) expect(has(plain, `claude-ext-permissions-${id}`)).toBe(false);
    const markup = tab({ data: data({ context: context({ project: "untrusted", answeredBy: "files" }), managedOnly: true }) });
    expect(markup).toContain(PROJECT_ACCESS_NOTE.untrusted!);
    for (const id of ["access", "files-only", "managed-only"]) expect(has(markup, `claude-ext-permissions-${id}`)).toBe(true);
  });

  test("each file that could not be read is named and can be shown", () => {
    const markup = tab({ data: data({ problems: [{ path: "/a/settings.json", code: "ext-settings-unparsable" }, { path: "/b/settings.json", code: "ext-settings-symlink" }] }) });
    expect(count(markup, "claude-ext-permissions-problem-reveal")).toBe(2);
    expect(markup).toContain("/a/settings.json could not be read");
    expect(markup).toContain("/b/settings.json is reached through a link to another place");
    expect(markup).toContain("Agetor lists what it holds and does not change it");
  });
  test("a place Agetor could not find is named as unknown, not as a file that could not be read", () => {
    const markup = tab({ data: data({ problems: [{ path: "/r/.claude/settings.local.json", code: "ext-settings-unknown-location" }] }) });
    expect(markup).toContain("could not tell where Claude keeps");
    expect(markup).not.toContain("could not be read");
  });

  test("the rows of a file read through a link are read-only and say why; the other files' rows are not", () => {
    const LINKED = "/repo/.claude/settings.json";
    const markup = tab({ data: data({
      problems: [{ path: LINKED, code: "ext-settings-symlink" }],
      rules: [rule({ source: "project", sourceLabel: "Shared with the project", path: LINKED, actions: [] }), rule({ rule: "Edit" })],
      folders: [folder({ path: LINKED, actions: [] })],
    }) });
    const rows = markup.split('data-testid="claude-ext-permissions-rule"').slice(1);
    expect(rows[0]).toContain(`title="${LINKED_REASON}"`);
    expect(rows[0]).toContain(`<span class="sr-only">. ${LINKED_REASON}</span>`);
    expect(has(rows[0]!, "claude-ext-permissions-rule-remove")).toBe(false);
    expect(has(rows[1]!, "claude-ext-permissions-rule-remove")).toBe(true);
    expect(markup.split('data-testid="claude-ext-permissions-folder"')[1]).toContain(`title="${LINKED_REASON}"`);
    // A row that is read-only for another reason does not claim a link.
    expect(tab({ data: data({ rules: [rule({ source: "managed", sourceLabel: "Managed by your organization", path: null, actions: [] })] }) })).not.toContain(LINKED_REASON);
  });

  test("a backup account's own entries are set apart, said to be on it only, and can be removed", () => {
    const own = rule({ source: "own", sourceLabel: "Only Backup", path: "/backup/settings.json", behavior: "deny", rule: "Bash(rm:*)" });
    const markup = tab({ data: data({ rules: [own, rule()], folders: [] }) });
    expect(markup).toContain("What is marked “Only Backup” is in this account’s own settings file. It can be removed here");
    expect(has(markup, "claude-ext-permissions-own")).toBe(true);
    const row = /<li[^>]*data-source="own"[^>]*>/.exec(markup)![0];
    expect(row).toContain("border-dashed");
    expect(markup).toContain('aria-label="Remove the deny rule Bash(rm:*) from Only Backup"');
    expect(has(tab({ data: data() }), "claude-ext-permissions-own")).toBe(false);
  });

  test("a 200-character rule is cut with its whole text in the title, and hidden characters are written out", () => {
    const long = `Bash(${"x".repeat(200)})`;
    const markup = tab({ data: data({ rules: [rule({ rule: long }), rule({ rule: "Bash(a\u202Eb)" })] }) });
    expect(markup).toMatch(new RegExp(`<p class="truncate[^"]*" title="${long.replace(/[()]/g, "\\$&")}">`));
    expect(markup).toContain(">Bash(a\\u202eb)<");
  });

  test("the same rule in two files: each Remove has its own name, with the file's label", () => {
    const markup = tab({ data: data({ rules: [rule(), rule({ source: "local", sourceLabel: "Only me, this repository", path: "/repo/.claude/settings.local.json" })], folders: [] }) });
    const names = [...markup.matchAll(/data-testid="claude-ext-permissions-rule-remove"[^>]*aria-label="([^"]+)"|aria-label="([^"]+)"[^>]*data-testid="claude-ext-permissions-rule-remove"/g)].map((m) => m[1] ?? m[2]);
    expect(names).toHaveLength(2);
    expect(new Set(names).size).toBe(2);
    expect(names[1]).toContain("Only me, this repository");
  });

  test("a row keeps its React key when a row above it goes, so the focus stays on it", () => {
    const keysOf = (rules: RuleRow[]) => {
      const tree = PermissionsView({ data: data({ rules, folders: [] }), editable: true, form: null, ruleForm: null, folderForm: null, busy: () => false, onToggleForm: () => {}, onRemoveRule: () => {}, onRemoveFolder: () => {} });
      const found = new Map<string, string>();
      const walk = (node: unknown): void => {
        if (Array.isArray(node)) return node.forEach(walk);
        if (!isValidElement(node)) return;
        const props = node.props as Record<string, unknown>;
        if (props.kind === "rule" && typeof props.text === "string") found.set(props.text, String(node.key));
        Object.values(props).forEach(walk);
      };
      walk(tree);
      return found;
    };
    const [a, b] = [rule({ rule: "Read" }), rule({ rule: "Edit" })];
    const before = keysOf([a, b]);
    expect(before.size).toBe(2);
    expect(keysOf([b]).get("Edit")).toBe(before.get("Edit")!);
  });

  test("two rows that are the same get keys that do not change with their place", () => {
    expect(stableKeys(["a", "b", "a"], (x) => x)).toEqual(["a", "b", "a #2"]);
    expect(stableKeys(["b", "a"], (x) => x)).toEqual(["b", "a"]);
  });

  test("a row that is being removed says so and is off", () => {
    const view = (busy: boolean) => renderToStaticMarkup(
      <PermissionsView data={data()} editable form={null} ruleForm={null} folderForm={null} busy={() => busy} onToggleForm={() => {}} onRemoveRule={() => {}} onRemoveFolder={() => {}} />,
    );
    expect(view(true)).toMatch(/claude-ext-permissions-rule-remove"[^>]*aria-disabled="true"[^>]*>Removing…/);
    expect(view(false)).toMatch(/claude-ext-permissions-rule-remove"[^>]*>Remove</);
  });
});

describe("a failure", () => {
  const notice = (e: unknown) => renderToStaticMarkup(<SettingsFailureNotice failure={{ error: e }} onReveal={() => {}} testId="f" />);

  test("about a settings file names it and offers to show it", () => {
    for (const code of ["ext-settings-unparsable", "ext-settings-symlink", "ext-settings-conflict"] as const) {
      const markup = notice(refusal({ error: "Fix it by hand.", code, path: "/acct/settings.json" }));
      expect(markup).toContain("Fix it by hand.");
      expect(markup).toContain(">/acct/settings.json</p>");
      expect(has(markup, "f-reveal")).toBe(true);
    }
    // Named by the message already: not twice.
    expect(notice(UNPARSABLE)).not.toContain(">/acct/settings.json</p>");
  });
  test("a path is written out where characters in it would hide or reorder the text", () => {
    const path = "/acct/\u202esgnittes.json";
    const shown = "/acct/\\u202esgnittes.json";
    const failure = (error: string) => renderToStaticMarkup(
      <SettingsFailureNotice failure={{ error: refusal({ error, code: "ext-settings-unparsable", path }) }} onReveal={() => {}} testId="f" />,
    );
    // Named by the message or not: once, and in the button's title.
    for (const message of [`Agetor did not change ${path}.`, "Agetor did not change it."]) {
      const markup = failure(message);
      expect(markup).not.toContain("\u202e");
      expect(markup).toContain(`title="${shown}"`);
      expect(markup.split(shown)).toHaveLength(3);
    }
    __forTest.seedRead(SCOPE, "permissions", { data: data({ problems: [{ code: "ext-settings-unparsable", path }] }) });
    const problem = renderToStaticMarkup(<PermissionsTab scope={SCOPE} overview={null} intent={null} onIntentDone={() => {}} />);
    expect(problem).toContain(`title="${shown}"`);
    expect(problem.replace(/data-path="[^"]*"/, "")).not.toContain("\u202e");
  });

  test("about anything else has only its message", () => {
    const markup = notice(refusal({ error: "Claude would not accept that rule.", code: "invalid" }));
    expect(markup).toContain("Claude would not accept that rule.");
    expect(markup).toContain("Claude’s settings were not changed");
    expect(has(markup, "f-reveal")).toBe(false);
  });
  test("with a lost answer is not called a change that was not made", () => {
    for (const e of LOST) {
      const markup = notice(e);
      expect(markup).toContain("Agetor does not know whether this was done");
      expect(markup).not.toContain("were not changed");
    }
  });
  test("is drawn in the form it came from, at the row it came from, and above the list when that form or row is gone", () => {
    const [a, b] = [{}, {}];
    const failure = { from: a };
    expect(placeFailure(failure, a)).toEqual({ inForm: failure, atRow: null, aboveList: null });
    expect(placeFailure(failure, b)).toEqual({ inForm: null, atRow: null, aboveList: failure });
    expect(placeFailure(failure, null)).toEqual({ inForm: null, atRow: null, aboveList: failure });
    expect(placeFailure({ from: null }, null).aboveList).toEqual({ from: null });
    const fromRow = { from: null, row: "rule-remove:x" };
    expect(placeFailure(fromRow, null, new Set(["rule-remove:x"]))).toEqual({ inForm: null, atRow: fromRow, aboveList: null });
    expect(placeFailure(fromRow, null, new Set(["rule-remove:y"]))).toEqual({ inForm: null, atRow: null, aboveList: fromRow });
    expect(placeFailure(null, a)).toEqual({ inForm: null, atRow: null, aboveList: null });
  });
});

interface ToastOptions { description?: ReactNode; duration?: number; action?: { label: string; onClick(): void } }

describe("a stored change", () => {
  function ports(over: Partial<SettingsPorts> = {}) {
    const said: { kind: "success" | "warning" | "error"; title: string; opts: ToastOptions }[] = [];
    const say = (kind: "success" | "warning" | "error") => ((title: string, opts: ToastOptions = {}) => said.push({ kind, title, opts })) as unknown as SettingsPorts["toast"]["success"];
    const undone: [unknown, string][] = [];
    const revealed: string[] = [];
    const p: SettingsPorts = {
      toast: { success: say("success"), warning: say("warning"), error: say("error") },
      undo: async (scope, id) => (undone.push([scope, id]), { ok: true }),
      reveal: async (path) => (revealed.push(path), { revealed: true }),
      ...over,
    };
    return { p, said, undone, revealed };
  }
  const change = (run: () => Promise<ExtSettingsResult | { pending: true; jobId: string }>) => ({
    scope: SCOPE, key: "k", run, done: "Rule added", subject: { what: "The allow rule Edit", done: "added" },
    accountLabel: (id: string) => (id === "first" ? "First account" : id === "backup" ? "Backup account" : id),
  });

  test("is said with an Undo that puts back exactly that edit", async () => {
    const { p, said, undone } = ports();
    expect(await makeSettingsChange(change(async () => stored({ backupId: "b7" })), p)).toBeNull();
    expect(said.map((s) => [s.kind, s.title, s.opts.action?.label])).toEqual([["success", "Rule added", "Undo"]]);
    said[0]!.opts.action!.onClick();
    await until(() => said.length === 2);
    expect(undone).toEqual([[SCOPE, "b7"]]);
    expect(said[1]).toMatchObject({ kind: "success", title: "Undone" });
  });

  test("an Undo the stack's copy did not bring everywhere says so, in the core's words", async () => {
    const note = "Backup account did not get it back: it kept its own rule deny Bash(rm:*).";
    const { p, said } = ports({ undo: async () => ({ ok: true, waiting: 0, held: false, mirrored: false, note }) });
    await makeSettingsChange(change(async () => stored()), p);
    said[0]!.opts.action!.onClick();
    await until(() => said.length === 2);
    expect(said[1]).toMatchObject({ kind: "warning", title: "Undone", opts: { duration: Infinity } });
    expect(words(said[1]!.opts)).toContain(note);
  });

  test("one with a note, or that a stack's copy did not bring everywhere, is a warning that stays, keeps its Undo and its line breaks", async () => {
    const first = { writeAccount: "first" };
    const answers: [Partial<ExtSettingsResult>, string][] = [
      [{ ...first, mirrored: false, note: "Backup did not get it.\nCopy it by hand." }, "Backup did not get it.\nCopy it by hand."],
      [{ ...first, note: "Backup kept its own." }, "Backup kept its own."],
      [{ ...first, mirrored: false }, "Saved on First account. It was not copied to the stack’s other accounts."],
    ];
    for (const [over, text] of answers) {
      const { p, said, undone } = ports();
      await makeSettingsChange(change(async () => stored(over)), p);
      expect(said.map((s) => [s.kind, s.title, s.opts.duration, s.opts.action?.label])).toEqual([["warning", "Rule added", Infinity, "Undo"]]);
      expect(words(said[0]!.opts)).toBe(`<span class="whitespace-pre-line break-words">${text}</span>`);
      said[0]!.opts.action!.onClick();
      await until(() => said.length === 2);
      expect(undone).toEqual([[SCOPE, "b1"]]);
      // Nothing left out this time.
      expect(said[1]).toMatchObject({ kind: "success", title: "Undone" });
    }
    const { p, said } = ports();
    await makeSettingsChange(change(async () => stored({ ...first, mirrored: false, backupId: null, changed: false })), p);
    expect(said.map((s) => [s.kind, s.opts.duration, s.opts.action])).toEqual([["warning", Infinity, undefined]]);
  });

  test("an Undo that is refused says why, and shows the file", async () => {
    const { p, said, revealed } = ports({ undo: async () => { throw refusal({ error: "It was changed after that edit.", code: "ext-settings-conflict", path: "/acct/settings.json" }); } });
    await makeSettingsChange(change(async () => stored()), p);
    said[0]!.opts.action!.onClick();
    await until(() => said.length === 2);
    expect(said[1]).toMatchObject({ kind: "error", title: "Could not undo", opts: { action: { label: "Show file" } } });
    expect(words(said[1]!.opts)).toContain("It was changed after that edit.");
    said[1]!.opts.action!.onClick();
    await until(() => revealed.length > 0);
    expect(revealed).toEqual(["/acct/settings.json"]);
  });

  test("a failure is returned with what was changed, and nothing is said to be done", async () => {
    const { p, said } = ports();
    expect(await makeSettingsChange(change(async () => { throw UNPARSABLE; }), p)).toEqual({ error: UNPARSABLE, subject: { what: "The allow rule Edit", done: "added" } });
    expect(said).toEqual([]);
  });

  test("an answer with a job is said done only once the job ended, with its result", async () => {
    let looks = 0;
    let finish = false;
    __forTest.setApi({
      getClaudeExtOverview: async () => { throw new Error("not asked"); },
      getClaudeExtJob: (async () => (looks++, finish ? { state: "done", result: stored({ backupId: "b9" }) } : { state: "running" })) as never,
    });
    __forTest.setSchedule((fn) => {
      const t = setTimeout(fn, 1);
      return () => clearTimeout(t);
    });
    const { p, said } = ports();
    const made = makeSettingsChange(change(async () => ({ pending: true, jobId: "j1" })), p);
    await until(() => looks >= 2);
    expect(said).toEqual([]);
    finish = true;
    expect(await made).toBeNull();
    expect(said.map((s) => [s.title, s.opts.action?.label])).toEqual([["Rule added", "Undo"]]);
  });

  test("a job that failed is a failure of the change", async () => {
    __forTest.setApi({
      getClaudeExtOverview: async () => { throw new Error("not asked"); },
      getClaudeExtJob: (async () => ({ state: "failed", status: 409, error: { error: "Agetor did not change it.", code: "ext-settings-conflict", path: "/a" } })) as never,
    });
    __forTest.setSchedule((fn) => {
      const t = setTimeout(fn, 1);
      return () => clearTimeout(t);
    });
    const { p, said } = ports();
    const failed = await makeSettingsChange(change(async () => ({ pending: true, jobId: "j2" })), p);
    expect(failed).toMatchObject({ error: { code: "ext-settings-conflict" } });
    expect(said).toEqual([]);
  });

  test("an Undo whose answer was lost is not called undone, nor not undone: it names the change", async () => {
    for (const e of LOST) {
      const { p, said } = ports({ undo: async () => { throw e; } });
      await makeSettingsChange(change(async () => stored()), p);
      said[0]!.opts.action!.onClick();
      await until(() => said.length === 2);
      expect(said[1]).toMatchObject({ kind: "error", title: "The change to the allow rule Edit may or may not have been undone." });
    }
  });

  test("an Undo the user called off at the question about the stack's other accounts is no failure", async () => {
    const asked = refusal({ error: "This would replace what Backup has.", code: "ext-stack-replaces", replaces: [{ harnessId: "backup", label: "Backup", kind: "rule", text: "deny Bash(rm:*)" }], accept: "a1" });
    const { p, said } = ports({ undo: async () => { throw asked; } });
    await makeSettingsChange(change(async () => stored()), p);
    said[0]!.opts.action!.onClick();
    await until(() => getClaudeExtState().replace.length === 1);
    answerClaudeExtReplace(getClaudeExtState().replace[0]!.id, false);
    await until(() => !getClaudeExtState().busy.size);
    expect(said).toHaveLength(1);
  });

  test("one the stack's other accounts did not get says where it is, in every case", () => {
    const pair = { writeAccount: "first", members: ["first", "backup"], mirrorsSettings: false };
    const label = (id: string) => ({ first: "First account", backup: "Backup account" })[id] ?? id;
    // On the first account and not copied: safe mode, or a copy that failed. The core's sentence says it, once.
    const note = "Copying it to the stack's other accounts did not work this time, so they do not have it yet.";
    expect(changeNotice(stored({ mirrored: false, writeAccount: "first", note }), "Rule added", label, pair)).toEqual({
      title: "Rule added", description: note, backupId: "b1",
    });
    // Without one, the tab's words, with what another account kept of its own.
    const kept = [{ harnessId: "backup", label: "Backup account", kind: "rule" as const, text: "deny Bash(rm:*)" }];
    expect(changeNotice(stored({ mirrored: false, writeAccount: "first", kept }), "Rule added", label, pair).description)
      .toBe("Saved on First account. It was not copied to Backup account. Backup account kept its own rule deny Bash(rm:*).");
    expect(changeNotice(stored({ mirrored: false, writeAccount: "first" }), "Rule added", label, { ...pair, mirrorsSettings: true }).description)
      .toBe("Saved on First account. It was not copied to Backup account.");
    // A backup's own entry.
    expect(changeNotice(stored({ mirrored: false, writeAccount: "backup" }), "Rule removed", label, pair).description).toBe("Changed on Backup account only.");
    // The stack is not known: still true.
    expect(changeNotice(stored({ mirrored: false, writeAccount: "first" }), "Rule added", label).description)
      .toBe("Saved on First account. It was not copied to the stack’s other accounts.");
    expect(changeNotice(stored(), "Rule added", label, pair).description).toBeUndefined();
    // A repository's file is no account's.
    expect(changeNotice(stored({ mirrored: false, writeAccount: null }), "Rule added", label, pair).description).toBeUndefined();
  });

  test("nothing written: no Undo, and it does not claim a change", async () => {
    const { p, said } = ports();
    await makeSettingsChange(change(async () => stored({ changed: false, backupId: null })), p);
    expect(said[0]!.title).toContain("Nothing was changed");
    expect(said[0]!.opts.action).toBeUndefined();
  });
});

describe("the tab at work", () => {
  const spies: Mock<(...a: never[]) => unknown>[] = [];
  let said: { title: string; opts: ToastOptions }[] = [];
  const realDocument = (globalThis as { document?: unknown }).document;
  beforeEach(() => {
    said = [];
    // The form slot asks which element has the focus; nothing here does.
    (globalThis as { document?: unknown }).document = { activeElement: null, body: {} };
    spies.push(
      spyOn(toast, "success").mockImplementation(((title: string, opts: ToastOptions) => said.push({ title, opts })) as never) as never,
      spyOn(toast, "warning").mockImplementation(((title: string, opts: ToastOptions) => said.push({ title, opts })) as never) as never,
      spyOn(toast, "error").mockImplementation(((title: string, opts: ToastOptions) => said.push({ title, opts })) as never) as never,
    );
  });
  afterEach(() => {
    for (const s of spies.splice(0)) s.mockRestore();
    if (realDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = realDocument;
  });

  /** Runs the tab's hooks and keeps what it returned last. */
  function mount(list: RulesResponse, over: Partial<PermissionsTabProps> = {}) {
    spies.push(spyOn(api, "listClaudeExtRules").mockImplementation((async () => list) as never) as never);
    let tree: ReactElement | null = null;
    function Probe() {
      tree = PermissionsTab({ scope: SCOPE, overview: null, intent: null, onIntentDone: () => {}, ...over });
      return createElement(Text, null, "tab");
    }
    const screen = render(createElement(Probe));
    const view = () => find<PermissionsViewProps>(tree, PermissionsView)?.props ?? null;
    return { unmount: screen.unmount, view, frame: () => (tree as ReactElement<{ failures: readonly unknown[] }>).props };
  }
  let focused = 0;
  const opener = { focus: () => focused++ } as unknown as HTMLElement;

  test("a rule is added, the form closes and gives the focus back, and the toast has an Undo", async () => {
    const sent: unknown[] = [];
    spies.push(spyOn(api, "addClaudeExtRule").mockImplementation((async (...a: unknown[]) => (sent.push(a), stored())) as never) as never);
    const t = mount(data());
    await until(t.view);
    t.view()!.onToggleForm("rule", opener);
    await until(() => t.view()!.form === "rule");
    const form = find<Parameters<typeof RuleForm>[0]>(t.view()!.ruleForm, RuleForm)!.props;
    expect(form.allowed).toEqual(["user", "local", "project"]);
    focused = 0;
    form.onSubmit({ behavior: "ask", rule: "Edit", scope: "local" });
    await until(() => t.view()!.form === null);
    expect(sent).toEqual([[SCOPE, { behavior: "ask", rule: "Edit", scope: "local" }]]);
    expect(focused).toBe(1);
    expect(said[0]).toMatchObject({ title: "Rule added", opts: { action: { label: "Undo" } } });
    t.unmount();
  });

  test("a refused rule keeps the form open with the reason in it", async () => {
    spies.push(spyOn(api, "addClaudeExtRule").mockImplementation((async () => { throw UNPARSABLE; }) as never) as never);
    const t = mount(data());
    await until(t.view);
    t.view()!.onToggleForm("rule", opener);
    await until(() => t.view()!.form === "rule");
    const form = () => find<Parameters<typeof RuleForm>[0]>(t.view()!.ruleForm, RuleForm)!.props;
    form().onSubmit({ behavior: "allow", rule: "Edit", scope: "user" });
    await until(() => form().error);
    expect(find<{ failure: unknown }>(form().error, SettingsFailureNotice)!.props.failure).toMatchObject({ error: UNPARSABLE });
    expect(t.view()!.form).toBe("rule");
    expect(t.frame().failures).toEqual([]);
    expect(said).toEqual([]);
    t.unmount();
  });

  test("a rule stored after its form was closed does not close the folder form opened since", async () => {
    let finish!: (r: ExtSettingsResult) => void;
    spies.push(spyOn(api, "addClaudeExtRule").mockImplementation((() => new Promise((r) => { finish = r; })) as never) as never);
    const t = mount(data());
    await until(t.view);
    t.view()!.onToggleForm("rule", opener);
    await until(() => t.view()!.form === "rule");
    const form = find<Parameters<typeof RuleForm>[0]>(t.view()!.ruleForm, RuleForm)!.props;
    form.onSubmit({ behavior: "allow", rule: "Edit", scope: "user" });
    await until(() => finish);
    form.onCancel();
    await until(() => t.view()!.form === null);
    t.view()!.onToggleForm("folder", opener);
    await until(() => t.view()!.form === "folder");
    finish(stored());
    await until(() => said.length === 1 && !find<{ busy: boolean }>(t.view()!.ruleForm, RuleForm)!.props.busy);
    expect(t.view()!.form).toBe("folder");
    t.unmount();
  });

  test("removing names the row's own file, once for two clicks; a refusal is shown at that row, and announced", async () => {
    const sent: unknown[] = [];
    spies.push(spyOn(api, "removeClaudeExtRule").mockImplementation((async (...a: unknown[]) => { sent.push(a); throw UNPARSABLE; }) as never) as never);
    const row = rule({ source: "local-worktree", behavior: "deny" });
    const t = mount(data({ rules: [row, rule({ rule: "Edit" })] }));
    await until(t.view);
    t.view()!.onRemoveRule(row);
    t.view()!.onRemoveRule(row);
    await until(() => t.view()!.rowFailures?.size);
    expect(sent).toEqual([[SCOPE, { behavior: "deny", rule: row.rule, source: "local-worktree" }]]);
    expect([...t.view()!.rowFailures!.keys()]).toEqual([ruleRemoveKey(row)]);
    expect(t.frame().failures).toEqual([]);
    const markup = renderToStaticMarkup(<PermissionsView {...t.view()!} />);
    const rows = markup.split('data-testid="claude-ext-permissions-rule"').slice(1);
    const [failed, other] = [rows.find((r) => r.includes('data-behavior="deny"'))!, rows.find((r) => r.includes('data-rule="Edit"'))!];
    expect(failed).toContain('role="alert"');
    expect(failed).toContain('data-testid="claude-ext-permissions-failure"');
    expect(failed).toContain("it is not valid JSON");
    expect(other).not.toContain("claude-ext-permissions-failure");
    t.unmount();
  });

  test("two rows' refusals are each kept at their row, and one above the list does not take another's place", async () => {
    spies.push(spyOn(api, "removeClaudeExtRule").mockImplementation((async () => { throw UNPARSABLE; }) as never) as never);
    const [one, two] = [rule({ rule: "Edit" }), rule({ rule: "Read" })];
    const t = mount(data({ rules: [one, two] }));
    await until(t.view);
    t.view()!.onRemoveRule(one);
    await until(() => !t.view()!.busy(ruleRemoveKey(one)) && renderToStaticMarkup(<PermissionsView {...t.view()!} />).includes("claude-ext-permissions-failure"));
    t.view()!.onRemoveRule(two);
    await until(() => !t.view()!.busy(ruleRemoveKey(two)));
    await until(() => renderToStaticMarkup(<PermissionsView {...t.view()!} />).split('data-testid="claude-ext-permissions-failure"').length === 3);
    const rows = renderToStaticMarkup(<PermissionsView {...t.view()!} />).split('data-testid="claude-ext-permissions-rule"').slice(1);
    expect(rows.map((r) => r.includes('data-testid="claude-ext-permissions-failure"'))).toEqual([true, true]);
    t.unmount();
  });

  test("a backup account's own rule is removed from its own file", async () => {
    const sent: unknown[] = [];
    spies.push(spyOn(api, "removeClaudeExtRule").mockImplementation((async (_s: unknown, b: unknown) => (sent.push(b), stored({ mirrored: false, writeAccount: "h1" }))) as never) as never);
    spies.push(spyOn(api, "listHarnesses").mockImplementation((async () => ({ harnesses: [], statuses: [] })) as never) as never);
    const own = rule({ source: "own", sourceLabel: "Only Work", behavior: "deny", rule: "Bash(rm:*)" });
    const t = mount(data({ rules: [own], context: context({ stack: { writeAccount: "first", members: ["first", "h1"], mirrorsSettings: true } }) }));
    await until(t.view);
    t.view()!.onRemoveRule(own);
    await until(() => said.length === 1);
    expect(sent).toEqual([{ behavior: "deny", rule: "Bash(rm:*)", source: "own" }]);
    expect(said[0]!.title).toBe("Rule removed");
    expect(words(said[0]!.opts)).toContain("Changed on Work only.");
    t.unmount();
  });

  test("a change the user called off at the question about the stack keeps the form and what was typed, with no failure", async () => {
    let calls = 0;
    const asked = refusal({ error: "This would replace what Backup has.", code: "ext-stack-replaces", replaces: [{ harnessId: "backup", label: "Backup", kind: "rule", text: "deny Bash(rm:*)" }], accept: "a1" });
    spies.push(spyOn(api, "addClaudeExtRule").mockImplementation((async () => { calls++; if (calls === 1 || calls === 2) throw asked; return stored(); }) as never) as never);
    const t = mount(data());
    await until(t.view);
    t.view()!.onToggleForm("rule", opener);
    await until(() => t.view()!.form === "rule");
    const form = () => find<Parameters<typeof RuleForm>[0]>(t.view()!.ruleForm, RuleForm)!.props;
    form().onSubmit({ behavior: "allow", rule: "Edit", scope: "user" });
    await until(() => getClaudeExtState().replace.length === 1);
    expect(form().busy).toBe(true);
    answerClaudeExtReplace(getClaudeExtState().replace[0]!.id, false);
    await until(() => !form().busy);
    expect(t.view()!.form).toBe("rule");
    expect(form().error).toBeFalsy();
    expect(t.frame().failures).toEqual([]);
    expect(said).toEqual([]);
    // Asked again, and accepted this time: sent again with the answer, and stored.
    form().onSubmit({ behavior: "allow", rule: "Edit", scope: "user" });
    await until(() => getClaudeExtState().replace.length === 1);
    answerClaudeExtReplace(getClaudeExtState().replace[0]!.id, true);
    await until(() => t.view()!.form === null);
    expect(calls).toBe(3);
    expect(said[0]).toMatchObject({ title: "Rule added" });
    t.unmount();
  });

  test("the forms name the account a change for all projects is written to, and where Only me is kept", async () => {
    spies.push(spyOn(api, "listHarnesses").mockImplementation((async () => ({ harnesses: [{ id: "first", label: "First account" }, { id: "h1", label: "Work" }], statuses: [] })) as never) as never);
    const t = mount(data({ context: context({ localInWorktree: true, stack: { writeAccount: "first", members: ["first", "h1"], mirrorsSettings: false } }) }));
    await until(t.view);
    t.view()!.onToggleForm("rule", opener);
    const formProps = () => find<Parameters<typeof RuleForm>[0]>(t.view()!.ruleForm, RuleForm)?.props;
    // Until the names are read the account is named by its id; a form handed no notes has nothing to wait for.
    await until(() => formProps() && (!formProps()!.scopeNotes || formProps()!.scopeNotes!.user?.includes("First account")));
    const notes = formProps()!.scopeNotes ?? {};
    expect(notes.user).toBe("Saved on First account only, because this stack does not copy rules, folders and hooks. Work does not get it.");
    expect(notes.local).toContain("goes away when the task’s worktree is removed");
    t.unmount();
  });

  test("a folder is added and removed with its own file", async () => {
    const sent: unknown[] = [];
    spies.push(spyOn(api, "addClaudeExtFolder").mockImplementation((async (_s: unknown, b: unknown) => (sent.push(["add", b]), stored())) as never) as never);
    spies.push(spyOn(api, "removeClaudeExtFolder").mockImplementation((async (_s: unknown, b: unknown) => (sent.push(["remove", b]), stored())) as never) as never);
    const t = mount(data());
    await until(t.view);
    t.view()!.onToggleForm("folder", opener);
    await until(() => t.view()!.form === "folder");
    find<Parameters<typeof FolderForm>[0]>(t.view()!.folderForm, FolderForm)!.props.onSubmit({ folder: "/x", scope: "user" });
    await until(() => said.length === 1);
    t.view()!.onRemoveFolder(folder());
    await until(() => said.length === 2);
    expect(sent).toEqual([["add", { folder: "/x", scope: "user" }], ["remove", { folder: "/srv/data", scope: "project" }]]);
    t.unmount();
  });

  test("a change that stayed on another account names it by its label", async () => {
    spies.push(spyOn(api, "listHarnesses").mockImplementation((async () => ({ harnesses: [{ id: "first", label: "First account" }], statuses: [] })) as never) as never);
    spies.push(spyOn(api, "removeClaudeExtRule").mockImplementation((async () => stored({ mirrored: false, writeAccount: "first" })) as never) as never);
    const t = mount(data({ context: context({ stack: { writeAccount: "first", members: ["first", "h1"], mirrorsSettings: false } }) }));
    await until(t.view);
    // The names are in once the form says which account a change goes to.
    t.view()!.onToggleForm("rule", opener);
    await until(() => find<Parameters<typeof RuleForm>[0]>(t.view()!.ruleForm, RuleForm)?.props.scopeNotes?.user?.includes("First account"));
    t.view()!.onRemoveRule(rule());
    await until(() => said.length === 1);
    expect(words(said[0]!.opts)).toContain("Saved on First account. It was not copied to Work.");
    t.unmount();
  });

  test("a failure that comes after the tab is gone is said in a toast, a lost answer as one", async () => {
    let fail!: (e: Error) => void;
    spies.push(spyOn(api, "removeClaudeExtRule").mockImplementation((() => new Promise((_, r) => { fail = r; })) as never) as never);
    const t = mount(data());
    await until(t.view);
    t.view()!.onRemoveRule(rule());
    await until(() => fail);
    t.unmount();
    fail(UNPARSABLE);
    await until(() => said.length === 1);
    expect(said[0]).toMatchObject({ title: "Claude’s settings were not changed", opts: { action: { label: "Show file" } } });
    expect(words(said[0]!.opts)).toContain("it is not valid JSON");

    const again = mount(data());
    await until(again.view);
    const before = fail;
    again.view()!.onRemoveRule(rule());
    await until(() => fail !== before);
    again.unmount();
    fail(LOST[0]!);
    await until(() => said.length === 2);
    expect(said[1]!.title).toBe("The allow rule Bash(npm test *) may or may not have been removed.");
    expect(words(said[1]!.opts)).toContain("Look at the list before you try again.");
  });

  test("an intent is taken, or the window would hand it over for ever", async () => {
    const intent: ClaudeExtIntent = { kind: "focus", focus: "x" };
    let taken = 0;
    const t = mount(data(), { intent, onIntentDone: () => taken++ });
    await until(() => taken > 0);
    t.unmount();
  });
});

describe("an open form", () => {
  test("blocks the other form's button, with the reason", () => {
    const view = (form: "rule" | null) => renderToStaticMarkup(
      <PermissionsView data={data()} editable form={form} ruleForm={<i>rule form</i>} folderForm={<i>folder form</i>} busy={() => false} onToggleForm={() => {}} onRemoveRule={() => {}} onRemoveFolder={() => {}} />,
    );
    const button = (markup: string, id: string) => new RegExp(`<button[^>]*data-testid="claude-ext-permissions-${id}"`).exec(markup)![0];
    expect(view("rule")).toContain("rule form");
    expect(view("rule")).not.toContain("folder form");
    expect(button(view("rule"), "add-folder")).toContain('aria-disabled="true" title="Save or cancel the open form first"');
    expect(button(view("rule"), "add-rule")).toContain('aria-expanded="true"');
    expect(button(view(null), "add-folder")).not.toContain("aria-disabled=");
  });
});
