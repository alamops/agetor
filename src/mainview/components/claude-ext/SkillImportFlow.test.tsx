// The flow's state with its effects on ink's renderer, and what it draws as static markup (there is no DOM in `bun test`).
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Text } from "ink";
import { render } from "ink-testing-library";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import type { ExtContext, ExtJob, ExtReply, ExtScope, SkillImportPreview, SkillImportResponse } from "../../../shared/claude-ext.ts";
import { api, ClaudeExtApiError } from "@/lib/api";
import { ApiTransitError } from "@/lib/net-retry";
import { __forTest, getClaudeExtState } from "@/lib/claude-ext-store";
import { previewRequest, SkillImportFlow, SkillImportReview, useSkillImport, type SkillImport, type SkillImportReviewProps } from "./SkillImportFlow.tsx";

const TASK: ExtScope = { task: "t1" };
const context: ExtContext = {
  harnessId: "h1", harnessLabel: "Claude", email: null, taskId: "t1", answeredBy: "live", project: "listed", scopes: ["user", "local", "project"],
  turnOpen: false, hasConversation: false, claudeVersion: null, stack: null,
};
const found = (over: Partial<SkillImportPreview> = {}): SkillImportPreview => ({
  previewId: "p1", source: "https://example.com/team/skills.git", expiresAt: Date.now() + 600_000,
  skills: [{ name: "notes", description: "Writes notes" }],
  files: [
    { path: "notes/SKILL.md", size: 100, executable: false, script: false },
    { path: "notes/run.sh", size: 2_000, executable: true, script: true },
  ],
  ...over,
});
const imported = (over: Partial<SkillImportResponse> = {}): SkillImportResponse => ({ ok: true, waiting: 0, held: false, names: ["notes"], ...over });
const refusal = (error: string, code: string, status = 400) => new ClaudeExtApiError(error, status, { error, code });

const preview = spyOn(api, "previewClaudeExtSkillImport");
const install = spyOn(api, "importClaudeExtSkills");
const success = spyOn(toast, "success");
const failed = spyOn(toast, "error");
beforeEach(() => {
  __forTest.reset();
  preview.mockReset();
  install.mockReset();
  success.mockReset().mockImplementation(() => 0);
  failed.mockReset().mockImplementation(() => 0);
});
afterEach(() => __forTest.reset());
afterAll(() => {
  for (const s of [preview, install, success, failed]) s.mockRestore();
});

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
async function until(ok: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !ok(); i++) await settle();
  if (!ok()) throw new Error("it never happened");
}

function mount() {
  let flow!: SkillImport;
  let done = 0;
  function Probe() {
    flow = useSkillImport(TASK, () => void done++);
    return <Text>{flow.reading ? "reading" : flow.preview ? `shows ${flow.preview.previewId}` : "source"}</Text>;
  }
  const app = render(<Probe />);
  return { app, flow: () => flow, done: () => done, shown: () => app.lastFrame() };
}

describe("importing", () => {
  test("looks first, and copies only what was shown, when asked", async () => {
    preview.mockImplementation(async () => found());
    install.mockImplementation(async () => imported({ waiting: 1 }));
    const t = mount();
    await t.flow().look({ git: "https://example.com/team/skills.git" });
    await until(() => t.shown() === "shows p1");
    expect(preview.mock.calls[0]).toEqual([TASK, { git: "https://example.com/team/skills.git" }]);
    expect(install).not.toHaveBeenCalled();
    await t.flow().install("project");
    expect(install.mock.calls).toEqual([[TASK, { previewId: "p1", scope: "project" }]]);
    expect(success.mock.calls[0]).toEqual(["Imported notes", { description: "It applies in this session when this turn ends." }]);
    expect(t.done()).toBe(1);
    t.app.unmount();
  });

  test("a preview that becomes a job is shown after the flow was closed and opened again, until it is thrown away", async () => {
    let job: ExtJob = { state: "running" };
    let look: (() => void) | null = null;
    __forTest.setApi({ getClaudeExtOverview: () => new Promise(() => {}), getClaudeExtJob: async () => job });
    __forTest.setSchedule((fn, ms) => {
      if (ms < 30_000) look = fn;
      return () => {};
    });
    preview.mockImplementation(async (): Promise<ExtReply<SkillImportPreview>> => ({ pending: true, jobId: "j1" }));
    const first = mount();
    void first.flow().look({ git: "https://example.com/x.git" });
    await until(() => look !== null && first.shown() === "reading");
    first.app.unmount();

    const second = mount();
    expect(second.shown()).toBe("reading");
    job = { state: "done", result: found() };
    look!();
    await until(() => second.shown() === "shows p1");
    second.flow().discard();
    await until(() => second.shown() === "source");
    expect(getClaudeExtState().jobs.size).toBe(0);
    second.app.unmount();
  });

  test("a preview the core no longer keeps is not offered", () => {
    const seed = (expiresAt: number) =>
      __forTest.seed({ jobs: new Map([["j", { id: "j", scope: TASK, key: "skill-import-preview", startedAt: 1, state: "done" as const, result: found({ expiresAt }) }]]) });
    seed(Date.now() - 1);
    const old = mount();
    expect(old.shown()).toBe("source");
    old.app.unmount();
    seed(Date.now() + 60_000);
    const kept = mount();
    expect(kept.shown()).toBe("shows p1");
    kept.app.unmount();
  });

  test("a refused preview says why and shows no files", async () => {
    preview.mockImplementation(() => Promise.reject(refusal("There is no skill here", "invalid")));
    const t = mount();
    await t.flow().look({ path: "/x" });
    await until(() => t.flow().error !== null);
    expect(t.shown()).toBe("source");
    expect((t.flow().error as Error).message).toBe("There is no skill here");
    t.app.unmount();
  });

  test("a refused import keeps the files on screen; it did not end", async () => {
    preview.mockImplementation(async () => found());
    install.mockImplementation(() => Promise.reject(refusal("There is already a skill called notes here", "invalid")));
    const t = mount();
    await t.flow().look({ path: "/x" });
    await until(() => t.shown() === "shows p1");
    await t.flow().install("user");
    await until(() => t.flow().error !== null);
    expect(t.shown()).toBe("shows p1");
    expect(t.done()).toBe(0);
    expect(success).not.toHaveBeenCalled();
    t.app.unmount();
  });

  test("an import that fails after its tab was left is told by a toast", async () => {
    preview.mockImplementation(async () => found());
    let fail!: (e: unknown) => void;
    install.mockImplementation(() => new Promise((_, reject) => void (fail = reject)));
    const t = mount();
    await t.flow().look({ path: "/x" });
    await until(() => t.shown() === "shows p1");
    const ended = t.flow().install("user");
    await until(() => install.mock.calls.length === 1);
    t.app.unmount();
    fail(refusal("no room", "invalid"));
    await ended;
    const [title, options] = failed.mock.calls[0]! as unknown as [string, { description: ReactElement; duration: number }];
    expect(title).toBe("The import was not made");
    expect(renderToStaticMarkup(options.description)).toContain("no room");
    expect(options.duration).toBe(Infinity);
  });

  test("a source is asked for again the way it was given", () => {
    expect(previewRequest("/Users/me/skills")).toEqual({ path: "/Users/me/skills" });
    expect(previewRequest("C:\\skills")).toEqual({ path: "C:\\skills" });
    expect(previewRequest("https://example.com/x.git")).toEqual({ git: "https://example.com/x.git" });
    expect(previewRequest("git@example.com:team/x.git")).toEqual({ git: "git@example.com:team/x.git" });
  });
});

describe("the source form", () => {
  const html = () => renderToStaticMarkup(<SkillImportFlow scope={TASK} context={context} onClose={() => {}} />);
  test("asks for a folder or a Git address, with a labelled field and a picker", () => {
    const markup = html();
    expect(markup).toContain("A folder on this computer");
    expect(markup).toContain("A Git address");
    const input = /<input[^>]*data-testid="claude-ext-skills-import-folder"[^>]*>/.exec(markup)![0];
    expect(markup).toContain(`<label for="${/ id="([^"]+)"/.exec(input)![1]}"`);
    expect(markup).toContain('data-testid="claude-ext-skills-import-pick"');
  });
  test("while the files are read it says so, and can be left", () => {
    __forTest.seed({ busy: new Map([["task:t1 skill-import-preview", 1]]) });
    const markup = html();
    expect(markup).toContain('role="status"');
    expect(markup).toContain("Reading the files.");
    expect(markup).toMatch(/data-testid="claude-ext-skills-import-cancel"[^>]*>Back to the list/);
  });
});

describe("the files", () => {
  const review = (over: Partial<SkillImportReviewProps> = {}) =>
    renderToStaticMarkup(
      <SkillImportReview
        preview={found()} context={context} allowed={["user", "project"]} where={null} onWhere={() => {}} importing={false} error={null}
        onImport={() => {}} onLookAgain={() => {}} onBack={() => {}} onCancel={() => {}}
        {...over}
      />,
    );
  const rows = (markup: string) => [...markup.matchAll(/<li[^>]*data-testid="claude-ext-skills-import-file"[^>]*>(.*?)<\/li>/g)].map((m) => m[1]!.replace(/<[^>]+>/g, "|"));

  test("lists every file with its size, marks what can run, and asks", () => {
    const markup = review();
    expect(markup).toContain("Import this skill?");
    expect(markup).toContain("https://example.com/team/skills.git");
    expect(markup).toContain("2 files, 2.1 KB");
    const [doc, script] = rows(markup);
    expect(doc).toContain("notes/SKILL.md");
    expect(doc).toContain("100 B");
    expect(doc).not.toMatch(/Executable|Script/);
    expect(script).toMatch(/notes\/run\.sh.*Executable.*Script/);
    expect(markup).toContain("One of these files is a program or script.");
    expect(markup).toMatch(/data-testid="claude-ext-skills-import-submit"[^>]*>Import skill/);
  });
  test("without programs it warns about the text instead, and hidden characters in a path are written out", () => {
    const markup = review({ preview: found({ files: [{ path: "a\u202egnp.md", size: 1, executable: false, script: false }] }) });
    expect(markup).toContain("follows a skill&#x27;s text as instructions");
    expect(markup).toContain("a\\u202egnp.md");
  });
  test("several skills are counted in the question and on the button", () => {
    const markup = review({ preview: found({ skills: [{ name: "a", description: "" }, { name: "b", description: "B" }] }) });
    expect(markup).toContain("Import these 2 skills?");
    expect(markup).toContain("Import 2 skills");
    expect(markup).toContain("It does not say what it is for.");
  });
  test("a copy that is gone can be looked at again; another refusal cannot be fixed that way", () => {
    expect(review({ error: refusal("no longer kept", "not-found", 404) })).toContain("claude-ext-skills-import-look-again");
    expect(review({ error: refusal("changed", "ext-changed", 409) })).toContain("claude-ext-skills-import-look-again");
    const taken = review({ error: refusal("There is already a skill called notes here", "invalid") });
    expect(taken).toContain("There is already a skill called notes here");
    expect(taken).toContain("The import was not made");
    expect(taken).not.toContain("claude-ext-skills-import-look-again");
  });
  test("an import whose answer was lost is not called a failure", () => {
    for (const e of [new ApiTransitError("in transit"), refusal("lost track", "ext-not-confirmed", 504)]) {
      const markup = review({ error: e });
      expect(markup).toContain("Agetor does not know whether this was done");
      expect(markup).not.toContain("The import was not made");
    }
  });
});
