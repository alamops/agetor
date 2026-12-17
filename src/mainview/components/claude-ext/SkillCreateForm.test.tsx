// The form as static markup (no DOM), and the rules it checks before it asks the core.
import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ExtContext, ExtScope } from "../../../shared/claude-ext.ts";
import { ClaudeExtApiError } from "@/lib/api";
import { __forTest } from "@/lib/claude-ext-store";
import { ApiTransitError } from "@/lib/net-retry";
import { allowedSkillScopes, SkillCreateForm, skillDraftErrors, SkillErrorNotice, skillScopeChoice } from "./SkillCreateForm.tsx";

const TASK: ExtScope = { task: "t1" };
const context = (over: Partial<ExtContext> = {}): ExtContext => ({
  harnessId: "h1", harnessLabel: "Claude", email: null, taskId: "t1", answeredBy: "live", project: "listed", scopes: ["user", "local", "project"],
  turnOpen: false, hasConversation: false, claudeVersion: null, stack: null, ...over,
});
const form = (c: ExtContext | null) => renderToStaticMarkup(<SkillCreateForm scope={TASK} context={c} onClose={() => {}} />);
afterEach(() => __forTest.reset());

describe("where a skill can be kept", () => {
  test("the account or the repository, never only this checkout", () => {
    expect(allowedSkillScopes(context())).toEqual(["user", "project"]);
    expect(allowedSkillScopes(context({ scopes: ["user"] }))).toEqual(["user"]);
    expect(allowedSkillScopes(null)).toEqual(["user"]);
    expect(skillScopeChoice("project", ["user", "project"])).toBe("project");
    expect(skillScopeChoice("project", ["user"])).toBe("user");
    expect(skillScopeChoice("local", ["user", "project"])).toBe("user");
    expect(form(context())).not.toContain("claude-ext-skills-create-scope-local");
    expect(form(context())).toContain("claude-ext-skills-create-scope-project");
    expect(form(null)).not.toContain("claude-ext-skills-create-scope-project");
  });
});

describe("the draft", () => {
  const good = { name: "release-notes", description: "Writes notes", body: "" };
  test("a name and a description the core takes pass, at their limits too", () => {
    expect(skillDraftErrors(good)).toEqual({});
    expect(skillDraftErrors({ ...good, name: "a".repeat(64), description: "d".repeat(1_024) })).toEqual({});
    expect(skillDraftErrors({ ...good, name: " 9lives " })).toEqual({});
  });
  test("others are refused beside the field", () => {
    for (const name of ["", "Release", "a b", "-a", "a/b", "a_b", "a".repeat(65)]) expect(skillDraftErrors({ ...good, name }).name).toBeDefined();
    for (const description of ["", "  ", "d".repeat(1_025)]) expect(skillDraftErrors({ ...good, description }).description).toBeDefined();
  });
});

describe("the form", () => {
  test("every control has a label, and it says nothing is wrong before the first try", () => {
    const html = form(context());
    for (const id of ["name", "description", "body"]) {
      const control = new RegExp(`<(?:input|textarea)[^>]*data-testid="claude-ext-skills-create-${id}"[^>]*>`).exec(html)![0];
      expect(html).toContain(`<label for="${/ id="([^"]+)"/.exec(control)![1]}"`);
      expect(control).not.toContain("aria-invalid");
    }
  });
  test("while it is created the button says so and does not lose the focus", () => {
    __forTest.seed({ busy: new Map([["task:t1 skill-create", 1]]) });
    const html = form(context());
    expect(html).toMatch(/aria-disabled="true"[^>]*data-testid="claude-ext-skills-create-submit"[^>]*>Creating…/);
  });
  test("during a turn it says when the skill applies", () => {
    expect(form(context({ turnOpen: true }))).toContain("It applies when this turn ends.");
    expect(form(context())).not.toContain("It applies when this turn ends.");
  });
});

describe("results and refusals", () => {
  test("a refusal about a file offers to show it, any other does not", () => {
    const link = new ClaudeExtApiError("a link", 409, { error: "a link", code: "ext-settings-symlink", path: "/a/skills" });
    const taken = new ClaudeExtApiError("taken", 400, { error: "taken", code: "invalid" });
    const html = renderToStaticMarkup(<SkillErrorNotice error={link} title="Not made" testId="e" />);
    expect(html).toContain('role="alert"');
    expect(html).toContain("a link");
    expect(html).toContain("Show file");
    expect(renderToStaticMarkup(<SkillErrorNotice error={taken} title="Not made" testId="e" />)).not.toContain("Show file");
  });
  test("a change whose answer was lost is not called a failure; a look that got none still is one", () => {
    const notice = (looked: boolean) => renderToStaticMarkup(<SkillErrorNotice error={new ApiTransitError("in transit")} title="Not made" looked={looked} testId="e" />);
    expect(notice(false)).toContain("Agetor does not know whether this was done");
    expect(notice(false)).not.toContain("Not made");
    expect(notice(true)).toContain("Not made");
  });
});
