// The form as static markup (no DOM), and the rules it checks before it asks the core.
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { toast } from "sonner";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ExtContext, ExtScope } from "../../../shared/claude-ext.ts";
import { api, ClaudeExtApiError } from "@/lib/api";
import { __forTest, answerClaudeExtReplace, getClaudeExtState } from "@/lib/claude-ext-store";
import { ApiTransitError } from "@/lib/net-retry";
import { allowedSkillScopes, SkillCreateForm, skillDraftErrors, SkillErrorNotice, skillScopeChoice } from "./SkillCreateForm.tsx";
import { mount, until } from "./servers-test-host.ts";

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
  test("the names Claude Code keeps for itself are refused, in any letter case, before anything is sent", () => {
    for (const name of ["synced", "anthropic-skills", "Synced", "Anthropic-Skills", " SYNCED "]) {
      expect(skillDraftErrors({ ...good, name }).name).toBe("Claude Code keeps this name for itself and would never load a skill of that name. Choose another one.");
    }
    expect(skillDraftErrors({ ...good, name: "synced-notes" })).toEqual({});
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
    // Leaving the form does not take the request back, so its button does not say it does.
    expect(html).toMatch(/data-testid="claude-ext-skills-create-cancel"[^>]*>Close</);
    __forTest.reset();
    expect(form(context())).toMatch(/data-testid="claude-ext-skills-create-cancel"[^>]*>Cancel</);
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
    // What it was about is named, when the form says it.
    const named = renderToStaticMarkup(
      <SkillErrorNotice error={new ApiTransitError("in transit")} title="Not made" subject={{ what: "The skill kit", done: "created" }} testId="e" />,
    );
    expect(named).toContain("The skill kit may or may not have been created.");
  });
});

describe("a creation the user declined", () => {
  const create = spyOn(api, "createClaudeExtSkill");
  const failed = spyOn(toast, "error");
  afterAll(() => {
    create.mockRestore();
    failed.mockRestore();
  });

  test("for what the stack's other accounts would lose, is neither shown nor told, and the form stays", async () => {
    failed.mockReset().mockImplementation(() => 0);
    create.mockReset().mockImplementation(() =>
      Promise.reject(
        new ClaudeExtApiError("It replaces", 409, {
          error: "It replaces", code: "ext-stack-replaces", replaces: [{ harnessId: "h2", label: "Second", kind: "skill", text: "kit" }], accept: "a1",
        }),
      ),
    );
    let closed = 0;
    const s = await mount(<SkillCreateForm scope={TASK} context={context()} onClose={() => void closed++} />);
    await s.type("claude-ext-skills-create-name", "kit");
    await s.type("claude-ext-skills-create-description", "Builds kits");
    await s.submit("claude-ext-skills-create-form");
    await until("it was asked", () => getClaudeExtState().replace.length > 0);
    answerClaudeExtReplace(getClaudeExtState().replace[0]!.id, false);
    await until("the creation ended", () => !s.text().includes("Creating…"));
    // Time for its end to be drawn; typing flushes what is drawn.
    await new Promise((resolve) => setTimeout(resolve, 30));
    await s.type("claude-ext-skills-create-body", "Do it.");
    expect(s.has("claude-ext-skills-create-error")).toBe(false);
    expect(failed).not.toHaveBeenCalled();
    expect(closed).toBe(0);
    expect(create).toHaveBeenCalledTimes(1);
    await s.unmount();
  });
});

describe("a creation that was made", () => {
  test("one the stack's copy did not bring everywhere says so once, in the core's words, and stays until it is closed", async () => {
    // Its own spies, made and taken back here: the other describe spies on the same method.
    const create = spyOn(api, "createClaudeExtSkill");
    const said = { success: spyOn(toast, "success").mockImplementation(() => 0), warning: spyOn(toast, "warning").mockImplementation(() => 0) };
    const note = "Backup did not get it:\nit kept its own skill kit.";
    create.mockReset().mockImplementation(async () => ({
      ok: true, waiting: 0, held: false, name: "kit", path: "/home/me/.claude/skills/kit", mirrored: false,
      kept: [{ harnessId: "h2", label: "Backup", kind: "skill", text: "kit" }], note,
    }));
    const s = await mount(<SkillCreateForm scope={TASK} context={context()} onClose={() => {}} />);
    await s.type("claude-ext-skills-create-name", "kit");
    await s.type("claude-ext-skills-create-description", "Builds kits");
    await s.submit("claude-ext-skills-create-form");
    await until("it was told", () => said.warning.mock.calls.length + said.success.mock.calls.length > 0);
    expect(said.success).not.toHaveBeenCalled();
    const [title, options] = said.warning.mock.calls[0]! as unknown as [string, { description: ReactElement; duration: number; action: { label: string } }];
    expect(title).toBe("Created the skill kit");
    expect(options).toMatchObject({ duration: Infinity, action: { label: "Open" } });
    expect(renderToStaticMarkup(options.description)).toBe(`<span class="whitespace-pre-line break-words">${note}</span>`);
    await s.unmount();
    create.mockRestore();
    for (const spy of Object.values(said)) spy.mockRestore();
  });
});
