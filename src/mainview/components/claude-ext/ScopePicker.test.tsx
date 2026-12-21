import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ExtConfigScope, ExtContext } from "../../../shared/claude-ext.ts";
import { ScopePicker, scopeChoice, settingsScopeNotes, type ScopePickerProps } from "./ScopePicker.tsx";

const ALL: ExtConfigScope[] = ["user", "local", "project"];
const html = (over: Partial<ScopePickerProps> = {}) => renderToStaticMarkup(<ScopePicker value={null} onChange={() => {}} allowed={ALL} {...over} />);
const radios = (markup: string) =>
  [...markup.matchAll(/<button[^>]*role="radio"[^>]*aria-checked="(\w+)"[^>]*data-value="([^"]+)".*?<span class="[^"]*truncate">([^<]+)<\/span><\/button>/g)].map((m) => ({ value: m[2], label: m[3], checked: m[1] === "true" }));

describe("ScopePicker", () => {
  test("a labelled radiogroup of the three scopes, with All my projects preselected", () => {
    const markup = html();
    expect(radios(markup)).toEqual([
      { value: "user", label: "All my projects", checked: true },
      { value: "local", label: "Only me, this repository", checked: false },
      { value: "project", label: "Shared with the project", checked: false },
    ]);
    const labelId = /role="radiogroup" aria-labelledby="([^"]+)"/.exec(markup)![1];
    expect(markup).toMatch(new RegExp(`<label[^>]* id="${labelId}"[^>]*>Where to keep it</label>`));
    expect(markup).toContain("Applies in every project you open with this account.");
  });
  test("offers the other two only when they are allowed, and All my projects always", () => {
    const offered = (allowed: ExtConfigScope[]) => radios(html({ allowed })).map((r) => r.value);
    expect(offered(["user"])).toEqual(["user"]);
    expect(offered(["user", "project"])).toEqual(["user", "project"]);
    expect(offered(["project", "local"])).toEqual(["user", "local", "project"]);
    expect(offered([])).toEqual(["user"]);
  });
  test("a worktree's own local file is never offered, whatever it is handed", () => {
    const markup = html({ allowed: ["user", "local-worktree" as ExtConfigScope], value: "local-worktree" as ExtConfigScope });
    expect(radios(markup)).toEqual([{ value: "user", label: "All my projects", checked: true }]);
    expect(markup).not.toContain("local-worktree");
  });
  test("a picked scope is selected and explained; the caller's own explanation wins", () => {
    const markup = html({ value: "project" });
    expect(radios(markup).filter((r) => r.checked).map((r) => r.value)).toEqual(["project"]);
    expect(markup).toMatch(/<p[^>]*>Written to a file in this repository\./);
    expect(html({ value: "project", description: "Goes to .mcp.json" })).toMatch(/<p[^>]*>Goes to \.mcp\.json<\/p>/);
  });
  test("a pick that is no longer allowed shows, and submits, All my projects", () => {
    expect(radios(html({ value: "local", allowed: ["user"] }))).toEqual([{ value: "user", label: "All my projects", checked: true }]);
    expect(scopeChoice("local", ["user"])).toBe("user");
    expect(scopeChoice("local", ALL)).toBe("local");
    expect(scopeChoice(null, ALL)).toBe("user");
    expect(scopeChoice("local-worktree" as ExtConfigScope, ["user", "local-worktree" as ExtConfigScope])).toBe("user");
  });
  test("notes replace the sentence of the scopes they name, in the description and in each choice's title", () => {
    const markup = html({ notes: { user: "Saved on First only." } });
    expect(markup).toMatch(/<p[^>]*>Saved on First only\.<\/p>/);
    expect(markup).toContain('title="All my projects. Saved on First only."');
    expect(markup).toContain('title="Only me, this repository. Kept on this computer.');
    expect(html({ value: "local", notes: { user: "Saved on First only." } })).toMatch(/<p[^>]*>Kept on this computer\./);
  });
  test("disabled turns every choice off, and the test ids follow the group's", () => {
    const markup = html({ disabled: true, testId: "where" });
    expect(markup.match(/<button[^>]*disabled=""/g)).toHaveLength(3);
    for (const s of ALL) expect(markup).toContain(`data-testid="where-${s}"`);
  });
});

describe("what the scopes of a settings file mean here", () => {
  const context = (over: Partial<ExtContext> = {}): ExtContext => ({
    harnessId: "backup", harnessLabel: "Backup", email: null, taskId: "t1", answeredBy: "live", project: "listed", scopes: ["user", "local", "project"],
    turnOpen: false, hasConversation: false, claudeVersion: null, stack: null, ...over,
  });
  const label = (id: string) => ({ first: "First", backup: "Backup" })[id] ?? id;
  const stack = (mirrorsSettings: boolean) => ({ writeAccount: "first", members: ["first", "backup"], mirrorsSettings });

  test("All my projects names the account the change is written to, in each kind of stack", () => {
    expect(settingsScopeNotes(null, label)).toEqual({});
    expect(settingsScopeNotes(context(), label).user).toBe("Applies in every project you open with Backup.");
    expect(settingsScopeNotes(context({ stack: stack(true) }), label).user).toBe("Saved on First and copied to the other accounts of its stack. Applies in every project you open with any of them.");
    expect(settingsScopeNotes(context({ stack: stack(false) }), label).user).toBe("Saved on First only, because this stack does not copy rules, folders and hooks. Backup does not get it.");
    expect(settingsScopeNotes(context({ harnessId: "first", stack: stack(false) }), label).user).toBe("Saved on First only, because this stack does not copy rules, folders and hooks.");
    // A stack of one copies to nobody.
    expect(settingsScopeNotes(context({ stack: { writeAccount: "backup", members: ["backup"], mirrorsSettings: true } }), label).user).toBe("Applies in every project you open with Backup.");
  });
  test("Only me says it goes with the worktree where Claude keeps it there", () => {
    expect(settingsScopeNotes(context({ localInWorktree: true }), label).local).toContain("It goes away when the task’s worktree is removed.");
    expect(settingsScopeNotes(context(), label).local).toBeUndefined();
  });
  test("a name with a character that hides text is written out", () => {
    expect(settingsScopeNotes(context(), () => "Evil\u202e").user).toContain("Evil\\u202e");
  });
});
