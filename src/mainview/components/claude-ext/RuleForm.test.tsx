import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ExtConfigScope } from "../../../shared/claude-ext.ts";
import { EMPTY_FOLDER, EMPTY_RULE, FolderFormView, folderRequest, RuleFormView, ruleRequest, type FolderFormViewProps, type RuleFormViewProps } from "./RuleForm.tsx";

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
});

describe("the folder form", () => {
  test("the request is the trimmed folder; nothing for an empty one", () => {
    expect(folderRequest({ folder: " /srv/data ", scope: "project" }, ALL)).toEqual({ folder: "/srv/data", scope: "project" });
    expect(folderRequest(EMPTY_FOLDER, ALL)).toBeNull();
    expect(folder({ tried: true })).toContain("path first.");
  });
});
