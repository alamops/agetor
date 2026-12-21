import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ExtConfigScope } from "../../../shared/claude-ext.ts";
import { EMPTY_FOLDER, EMPTY_RULE, FolderFormView, folderRequest, RuleFormView, ruleRequest, type FolderFormViewProps, type RuleFormViewProps } from "./RuleForm.tsx";
import type { RuleBehavior } from "../../../shared/claude-ext.ts";

const ALL: ExtConfigScope[] = ["user", "local", "project"];
const noop = () => {};
const rule = (over: Partial<RuleFormViewProps> = {}) =>
  renderToStaticMarkup(<RuleFormView draft={EMPTY_RULE} tried={false} allowed={ALL} busy={false} onChange={noop} onSubmit={noop} onCancel={noop} {...over} />);
const folder = (over: Partial<FolderFormViewProps> = {}) =>
  renderToStaticMarkup(<FolderFormView draft={EMPTY_FOLDER} tried={false} allowed={ALL} busy={false} onChange={noop} onSubmit={noop} onCancel={noop} {...over} />);

describe("the rule form", () => {
  test("the request is the trimmed rule, where the user picked to keep it", () => {
    expect(ruleRequest({ behavior: "deny", rule: "  Bash(rm *) ", scope: "local" }, ALL)).toEqual({ behavior: "deny", rule: "Bash(rm *)", scope: "local" });
    expect(ruleRequest({ ...EMPTY_RULE, rule: "Edit" }, ALL)?.scope).toBe("user");
    expect(ruleRequest({ ...EMPTY_RULE, rule: "   " }, ALL)).toBeNull();
  });
  test("a rule Claude would leave out is refused before it is sent, with Claude's reason", () => {
    const refused: [RuleBehavior, string, string][] = [
      ["deny", "bash(rm *)", "Tool names start with a capital letter"],
      ["deny", "WebFetch(https://evil.example/*)", "A WebFetch rule names a site"],
      ["deny", "mcp__github(delete_*)", "A rule for an MCP server has no parentheses"],
      ["deny", "Read(src:*)", "Only Bash rules can have :*"],
      ["allow", "Bash(npm test", "The parentheses do not fit"],
    ];
    for (const [behavior, text, reason] of refused) {
      expect(ruleRequest({ behavior, rule: text, scope: null }, ALL)).toBeNull();
      expect(rule({ tried: true, draft: { behavior, rule: text, scope: null } })).toContain(reason);
      // Not before the user tried.
      expect(rule({ draft: { behavior, rule: text, scope: null } })).not.toContain(reason);
    }
  });
  test("every rule Claude takes is still sent, trimmed, among them some the old check refused", () => {
    const taken: [RuleBehavior, string][] = [
      ["allow", "Bash(npm test *)"], ["deny", "Bash(rm:*)"], ["allow", "Edit(src/**)"], ["allow", "WebFetch(domain:example.com)"],
      ["allow", "mcp__my-server"], ["allow", "mcp__my-server__get_*"], ["ask", "Read"], ["deny", "Edit(app/(auth)/**)"],
      ["allow", 'Bash(node -e "f()")'], ["allow", "  Edit  "], ["deny", "WebSearch"],
      ["allow", `Bash(if [ "$CLAUDE_TOOL_NAME" = "Edit" ]; then npx --yes @acme/x --config "/srv/.config/x.json" && echo done; fi)`],
    ];
    for (const [behavior, text] of taken) {
      expect(ruleRequest({ behavior, rule: text, scope: "local" }, ALL)).toEqual({ behavior, rule: text.trim(), scope: "local" });
      expect(rule({ tried: true, draft: { behavior, rule: text, scope: null } })).not.toContain('role="alert"');
    }
  });
  test("a scope that is no longer offered is not sent", () => {
    expect(ruleRequest({ ...EMPTY_RULE, rule: "Edit", scope: "project" }, ["user"])?.scope).toBe("user");
  });
  test("it asks for the rule only once the user tried", () => {
    expect(rule()).not.toContain("Write the rule first.");
    expect(rule({ tried: true })).toContain("Write the rule first.");
    expect(rule({ tried: true, draft: { ...EMPTY_RULE, rule: "Edit" } })).not.toContain("Write the rule first.");
  });
  test("every control is named, and the chosen behavior is explained", () => {
    const markup = rule({ draft: { ...EMPTY_RULE, behavior: "deny" } });
    const input = /<input[^>]*data-testid="claude-ext-permissions-rule-text"[^>]*>/.exec(markup)![0];
    expect(markup).toContain(`<label for="${/ id="([^"]+)"/.exec(input)![1]}"`);
    expect(markup).toContain('aria-labelledby="claude-ext-rule-behavior-label"');
    expect(markup).toMatch(/<p[^>]*>Claude never does this\.<\/p>/);
  });
  test("while it is saved nothing can be typed or chosen and the text keeps the focus, the button says so, and the form can still be closed", () => {
    const markup = rule({ busy: true, draft: { ...EMPTY_RULE, rule: "Edit" } });
    expect(markup).toMatch(/data-testid="claude-ext-permissions-rule-form-submit"[^>]*aria-disabled="true"[^>]*>Saving…/);
    expect(markup).toMatch(/<input[^>]*readOnly=""/);
    expect(markup).not.toMatch(/<input[^>]*disabled=""/);
    const close = /<button[^>]*rule-form-cancel"[^>]*>[^<]*/.exec(markup)![0];
    expect(close).toEndWith(">Close");
    expect(close).not.toContain("disabled=\"\"");
  });
  test("a failure is drawn inside the form", () => {
    expect(rule({ error: <p>no such rule</p> })).toContain("<p>no such rule</p>");
  });
  test("what each scope means here is said under the choice", () => {
    const notes = { user: "Saved on First account only.", local: "Kept in this task’s own folder." };
    expect(rule({ scopeNotes: notes })).toContain("Saved on First account only.");
    expect(rule({ scopeNotes: notes, draft: { ...EMPTY_RULE, scope: "local" } })).toContain("Kept in this task’s own folder.");
    expect(folder({ scopeNotes: notes })).toContain("Saved on First account only.");
  });
});

describe("the folder form", () => {
  test("the request is the trimmed folder; nothing for an empty one", () => {
    expect(folderRequest({ folder: " /srv/data ", scope: "project" }, ALL)).toEqual({ folder: "/srv/data", scope: "project" });
    expect(folderRequest(EMPTY_FOLDER, ALL)).toBeNull();
    expect(folder({ tried: true })).toContain("path first.");
  });
});
