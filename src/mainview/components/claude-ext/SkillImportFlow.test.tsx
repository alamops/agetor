// The flow's state with its effects on ink's renderer, and what it draws as static markup (there is no DOM in `bun test`).
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Text } from "ink";
import { render } from "ink-testing-library";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import type { ExtContext, ExtJob, ExtReply, ExtScope, SkillImportCandidate, SkillImportPreview, SkillImportResponse } from "../../../shared/claude-ext.ts";
import { api, ClaudeExtApiError } from "@/lib/api";
import { ApiTransitError } from "@/lib/net-retry";
import { __forTest, answerClaudeExtReplace, getClaudeExtState } from "@/lib/claude-ext-store";
import {
  __skillImportsForTest,
  previewRequest,
  SkillImportFlow,
  SkillImportReview,
  useSkillImport,
  type SkillImport,
  type SkillImportReviewProps,
} from "./SkillImportFlow.tsx";
import { mount as mount2, textOf, until as untilShown, type Screen } from "./servers-test-host.ts";

const TASK: ExtScope = { task: "t1" };
const context: ExtContext = {
  harnessId: "h1", harnessLabel: "Claude", email: null, taskId: "t1", answeredBy: "live", project: "listed", scopes: ["user", "local", "project"],
  turnOpen: false, hasConversation: false, claudeVersion: null, stack: null,
};
const skill = (name: string, over: Partial<SkillImportCandidate> = {}): SkillImportCandidate => ({
  name, description: `Writes ${name}`, folder: name, text: `---\nname: ${name}\n---\n# ${name}\n\nWrite **${name}**.\n`, turnsOn: [], ...over,
});
const found = (over: Partial<SkillImportPreview> = {}): SkillImportPreview => ({
  previewId: "p1", source: "https://example.com/team/skills.git", expiresAt: Date.now() + 600_000,
  skills: [skill("notes", { description: "Writes notes" })],
  skipped: [],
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
const warned = spyOn(toast, "warning");
const failed = spyOn(toast, "error");
beforeEach(() => {
  __forTest.reset();
  __skillImportsForTest.reset();
  preview.mockReset();
  install.mockReset();
  success.mockReset().mockImplementation(() => 0);
  warned.mockReset().mockImplementation(() => 0);
  failed.mockReset().mockImplementation(() => 0);
});
afterEach(() => {
  __forTest.reset();
  __skillImportsForTest.reset();
});
afterAll(() => {
  for (const s of [preview, install, success, warned, failed]) s.mockRestore();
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
    install.mockImplementation(async () => imported({ waiting: 1, note: "Backup did not get it.\nImport it there." }));
    const t = mount();
    await t.flow().look({ git: "https://example.com/team/skills.git" });
    await until(() => t.shown() === "shows p1");
    expect(preview.mock.calls[0]).toEqual([TASK, { git: "https://example.com/team/skills.git" }, { signal: expect.any(AbortSignal) }]);
    expect(install).not.toHaveBeenCalled();
    await t.flow().install("project", ["notes"]);
    expect(install.mock.calls).toEqual([[TASK, { previewId: "p1", scope: "project", names: ["notes"] }]]);
    const [title, options] = warned.mock.calls[0]! as unknown as [string, { description: ReactElement; duration: number }];
    expect([title, options.duration]).toEqual(["Imported notes", Infinity]);
    // Sonner draws a plain string on one line.
    expect(renderToStaticMarkup(options.description)).toBe(
      '<span class="whitespace-pre-line break-words">Backup did not get it.\nImport it there.\nIt applies in this session when this turn ends.</span>',
    );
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

  test("a look given up at its limit ends its request, and the files are not waited for any more", async () => {
    const limits: (() => void)[] = [];
    __forTest.setSchedule((fn, ms) => {
      if (ms === 300_000) limits.push(fn);
      return () => {};
    });
    preview.mockImplementation(() => new Promise(() => {}));
    const t = mount();
    void t.flow().look({ path: "/src/kit" });
    await until(() => preview.mock.calls.length === 1 && limits.length === 1);
    const signal = (preview.mock.calls[0]![2] as { signal?: AbortSignal } | undefined)?.signal;
    expect(signal?.aborted).toBe(false);
    limits[0]!();
    expect(signal?.aborted).toBe(true);
    await until(() => t.shown() === "source");
    t.app.unmount();
  });

  test("a preview the core no longer keeps is not offered when the flow is opened again", async () => {
    const expiresAt = Date.now() + 400;
    preview.mockImplementation(async () => found({ expiresAt }));
    const first = mount();
    await first.flow().look({ path: "/x" });
    await until(() => first.shown() === "shows p1");
    first.app.unmount();
    // Still kept: opened again, it is shown.
    const kept = mount();
    expect(kept.shown()).toBe("shows p1");
    kept.app.unmount();
    await new Promise((resolve) => setTimeout(resolve, expiresAt - Date.now() + 5));
    const old = mount();
    expect(old.shown()).toBe("source");
    old.app.unmount();
  });

  test("a preview that answers while the flow is closed is shown when it opens again", async () => {
    let answer!: (p: SkillImportPreview) => void;
    preview.mockImplementation(() => new Promise<SkillImportPreview>((resolve) => void (answer = resolve)));
    const first = mount();
    const looked = first.flow().look({ git: "https://example.com/team/skills.git" });
    await until(() => preview.mock.calls.length === 1 && first.shown() === "reading");
    first.app.unmount();
    answer(found());
    await looked;
    const second = mount();
    expect(second.shown()).toBe("shows p1");
    second.app.unmount();
  });

  test("an older look whose job ends after a newer look answered does not replace it", async () => {
    let job: ExtJob = { state: "running" };
    let poll: (() => void) | null = null;
    __forTest.setApi({ getClaudeExtOverview: () => new Promise(() => {}), getClaudeExtJob: async () => job });
    __forTest.setSchedule((fn, ms) => {
      if (ms < 30_000) poll = fn;
      return () => {};
    });
    preview
      .mockImplementationOnce(async (): Promise<ExtReply<SkillImportPreview>> => ({ pending: true, jobId: "j1" }))
      .mockImplementationOnce(async () => found({ previewId: "p2" }));
    const t = mount();
    const older = t.flow().look({ path: "/old" });
    await until(() => poll !== null);
    const newer = t.flow().look({ path: "/new" });
    await newer;
    expect(t.flow().preview?.previewId).toBe("p2");
    job = { state: "done", result: found({ previewId: "p1" }) };
    poll!();
    await older;
    await until(() => !t.flow().reading);
    expect(t.shown()).toBe("shows p2");
    t.app.unmount();
  });

  test("a look the core dropped for a newer one says so, and is not an error", async () => {
    preview.mockImplementation(() => Promise.reject(refusal("A newer look at an import replaced this one. Use the newer one", "ext-changed", 409)));
    const t = mount();
    await t.flow().look({ path: "/x" });
    await until(() => t.flow().replaced);
    expect(t.flow().error).toBeNull();
    expect(t.shown()).toBe("source");
    t.app.unmount();
    expect(renderToStaticMarkup(<SkillImportFlow scope={TASK} context={context} onClose={() => {}} />)).toContain("A newer look replaced this one");
  });

  test("an import the user declined to make, for what the stack's other accounts would lose, is not told and keeps the files", async () => {
    preview.mockImplementation(async () => found());
    install.mockImplementation(() =>
      Promise.reject(
        new ClaudeExtApiError("It replaces", 409, {
          error: "It replaces", code: "ext-stack-replaces", replaces: [{ harnessId: "h2", label: "Second", kind: "skill", text: "notes" }], accept: "a1",
        }),
      ),
    );
    const t = mount();
    await t.flow().look({ path: "/x" });
    await until(() => t.shown() === "shows p1");
    const ended = t.flow().install("user", ["notes"]);
    await until(() => getClaudeExtState().replace.length > 0);
    answerClaudeExtReplace(getClaudeExtState().replace[0]!.id, false);
    await ended;
    expect(t.flow().error).toBeNull();
    expect(failed).not.toHaveBeenCalled();
    expect(success).not.toHaveBeenCalled();
    expect(t.shown()).toBe("shows p1");
    t.app.unmount();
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
    await t.flow().install("user", ["notes"]);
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
    const ended = t.flow().install("user", ["notes"]);
    await until(() => install.mock.calls.length === 1);
    t.app.unmount();
    fail(refusal("no room", "invalid"));
    await ended;
    const [title, options] = failed.mock.calls[0]! as unknown as [string, { description: ReactElement; duration: number }];
    expect(title).toBe("The import was not made");
    expect(renderToStaticMarkup(options.description)).toContain("no room");
    expect(options.duration).toBe(Infinity);
  });

  test("an import whose answer was lost names the skills it was for, in the toast and on the files", async () => {
    preview.mockImplementation(async () => found({ skills: [skill("notes"), skill("tidy")] }));
    let fail!: (e: unknown) => void;
    install.mockImplementation(() => new Promise((_, reject) => void (fail = reject)));
    const t = mount();
    await t.flow().look({ path: "/x" });
    await until(() => t.shown() === "shows p1");
    const first = t.flow().install("user", ["notes"]);
    await until(() => install.mock.calls.length === 1);
    fail(new ApiTransitError("in transit"));
    await first;
    await until(() => t.flow().error !== null);
    install.mockImplementation(() => Promise.reject(new ApiTransitError("in transit")));
    expect(t.flow().subject).toEqual({ what: "The import of notes", done: "made" });
    const ended = t.flow().install("user", ["notes", "tidy"]);
    t.app.unmount();
    await ended;
    expect(failed.mock.calls.map((c) => c[0])).toEqual(["The import of notes, tidy may or may not have been made."]);
  });

  test("an import the stack's copy did not bring everywhere says so once, in the core's words, and stays until it is closed", async () => {
    const note = "Backup did not get it: it kept its own skill notes.";
    preview.mockImplementation(async () => found());
    install.mockImplementation(async () => imported({ mirrored: false, kept: [{ harnessId: "h2", label: "Backup", kind: "skill", text: "notes" }], note }));
    const t = mount();
    await t.flow().look({ path: "/x" });
    await until(() => t.shown() === "shows p1");
    await t.flow().install("user", ["notes"]);
    expect(success).not.toHaveBeenCalled();
    const [title, options] = warned.mock.calls[0]! as unknown as [string, { description: ReactElement; duration: number }];
    expect([title, options.duration]).toEqual(["Imported notes", Infinity]);
    expect(renderToStaticMarkup(options.description)).toContain(note);
    t.app.unmount();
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
    const markup = review({ preview: found({ skills: [skill("a", { description: "" }), skill("b", { description: "B" })] }) });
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
      const markup = review({ error: e, subject: { what: "The import of notes", done: "made" } });
      expect(markup).toContain("The import of notes may or may not have been made.");
      expect(markup).not.toContain("The import was not made");
    }
  });

  test("each skill can be chosen, all are at first, says what it turns on and keeps its SKILL.md to read as written", () => {
    const markup = review({
      preview: found({ skills: [skill("notes"), skill("deploy", { turnsOn: ["Runs a command when it loads: ./setup.sh", "Turns on the tools Bash and WebFetch"] })] }),
    });
    expect(markup).toMatch(/data-testid="claude-ext-skills-import-choose-notes"[^>]*checked/);
    expect(markup).toMatch(/data-testid="claude-ext-skills-import-choose-deploy"[^>]*checked/);
    expect(markup).toContain("Import 2 skills");
    const turnsOn = /data-testid="claude-ext-skills-import-turns-on-deploy"[^>]*>(.*?)<\/ul>/.exec(markup)![1]!;
    expect(turnsOn).toContain("Runs a command when it loads: ./setup.sh");
    expect(turnsOn).toContain("Turns on the tools Bash and WebFetch");
    expect(markup).not.toContain("claude-ext-skills-import-turns-on-notes");
    expect(markup).toContain("One skill turns on more than instructions");
    expect(markup).toContain('data-testid="claude-ext-skills-import-read-deploy"');
    // Closed at first: the text is read on demand.
    expect(markup).not.toContain("claude-ext-skills-import-text-deploy");
    const label = /<input[^>]*data-testid="claude-ext-skills-import-choose-notes"[^>]*>/.exec(markup)![0];
    expect(markup).toContain(`<label for="${/ id="([^"]+)"/.exec(label)![1]}"`);
  });

  test("what was left out is listed with why, and a plugin folder leads to the Plugins tab", () => {
    const markup = review({
      preview: found({
        skipped: [
          { folder: "kit", reason: "It is a plugin, not a skill. Add it from the Plugins tab." },
          { folder: "", reason: "It has no SKILL.md." },
        ],
      }),
    });
    const left = [...markup.matchAll(/data-testid="claude-ext-skills-import-skipped-row"[^>]*>(.*?)<\/li>/g)].map((m) => m[1]!.replace(/<[^>]+>/g, "|"));
    expect(left[0]).toContain("kit");
    expect(left[0]).toContain("Add it from the Plugins tab.");
    expect(left[1]).toContain("This folder");
    expect(left[1]).toContain("It has no SKILL.md.");
    expect(markup).toContain('data-testid="claude-ext-skills-import-open-plugins"');
    expect(review({ preview: found({ skipped: [{ folder: "x", reason: "It has no SKILL.md." }] }) })).not.toContain("claude-ext-skills-import-open-plugins");
    expect(review()).not.toContain("claude-ext-skills-import-skipped");
  });
});

describe("choosing what to import", () => {
  let screen: Screen | null = null;
  afterEach(async () => {
    await screen?.unmount();
    screen = null;
  });
  const props = (over: Partial<SkillImportReviewProps> = {}): SkillImportReviewProps => ({
    preview: found({ skills: [skill("notes"), skill("deploy"), skill("tidy")] }), context, allowed: ["user"], where: null, onWhere: () => {}, importing: false,
    error: null, onImport: () => {}, onLookAgain: () => {}, onBack: () => {}, onCancel: () => {}, ...over,
  });

  const check = async (s: Screen, testId: string, checked: boolean): Promise<void> => {
    (s.get(testId).props.onChange as (e: object) => void)({ target: { checked } });
    await untilShown(`${testId} is ${checked ? "" : "not "}checked`, () => s.get(testId).props.checked === checked);
  };

  test("only the chosen skills are imported; with none chosen Import says why and does nothing", async () => {
    const sent: string[][] = [];
    const s = (screen = await mount2(<SkillImportReview {...props({ onImport: (names) => void sent.push(names) })} />));
    await check(s, "claude-ext-skills-import-choose-deploy", false);
    expect(textOf(s.get("claude-ext-skills-import-submit"))).toBe("Import 2 skills");
    await s.press("claude-ext-skills-import-submit");
    expect(sent).toEqual([["notes", "tidy"]]);
    await check(s, "claude-ext-skills-import-choose-notes", false);
    await check(s, "claude-ext-skills-import-choose-tidy", false);
    expect(textOf(s.get("claude-ext-skills-import-none"))).toBe("Choose at least one skill to import.");
    const submit = s.get("claude-ext-skills-import-submit");
    expect(submit.props["aria-disabled"]).toBe(true);
    expect(submit.props["aria-describedby"]).toBe(s.get("claude-ext-skills-import-none").props.id);
    await s.press("claude-ext-skills-import-submit");
    expect(sent).toHaveLength(1);
  });

  test("Show files again keeps what was left out; a skill new in the files is chosen", async () => {
    preview.mockImplementation(async () => found({ previewId: "p1", source: "/src/kit", skills: [skill("notes"), skill("tidy")] }));
    install.mockImplementation(() => Promise.reject(refusal("no longer kept", "not-found", 404)));
    const s = (screen = await mount2(<SkillImportFlow scope={TASK} context={context} onClose={() => {}} />));
    await s.type("claude-ext-skills-import-folder", "/src/kit");
    await s.submit("claude-ext-skills-import-form");
    await untilShown("the files are shown", () => s.has("claude-ext-skills-import-review"));
    await check(s, "claude-ext-skills-import-choose-tidy", false);
    await s.press("claude-ext-skills-import-submit");
    await untilShown("the refusal is shown", () => s.has("claude-ext-skills-import-look-again"));
    preview.mockImplementation(async () => found({ previewId: "p2", source: "/src/kit", skills: [skill("notes"), skill("tidy"), skill("extra")] }));
    await s.press("claude-ext-skills-import-look-again");
    await untilShown("the new files are shown", () => s.has("claude-ext-skills-import-choose-extra"));
    expect(preview.mock.calls.at(-1)).toEqual([TASK, { path: "/src/kit" }, { signal: expect.any(AbortSignal) }]);
    expect(s.get("claude-ext-skills-import-choose-notes").props.checked).toBe(true);
    expect(s.get("claude-ext-skills-import-choose-tidy").props.checked).toBe(false);
    expect(s.get("claude-ext-skills-import-choose-extra").props.checked).toBe(true);
    // Another source is chosen anew.
    await s.press("claude-ext-skills-import-back");
    preview.mockImplementation(async () => found({ previewId: "p3", source: "/src/other", skills: [skill("notes"), skill("tidy")] }));
    await s.type("claude-ext-skills-import-folder", "/src/other");
    await s.submit("claude-ext-skills-import-form");
    await untilShown("the other files are shown", () => s.has("claude-ext-skills-import-review"));
    expect(s.get("claude-ext-skills-import-choose-tidy").props.checked).toBe(true);
  });

  test("a flow opened again while its look is read or after it failed shows the source it was given", async () => {
    let refuse!: (e: unknown) => void;
    preview.mockImplementation(() => new Promise((_, reject) => void (refuse = reject)));
    const first = await mount2(<SkillImportFlow scope={TASK} context={context} onClose={() => {}} />);
    await first.press("claude-ext-skills-import-kind-git");
    await first.type("claude-ext-skills-import-git", "https://example.com/team/kit.git");
    await first.submit("claude-ext-skills-import-form");
    await untilShown("it is read", () => first.has("claude-ext-skills-import-reading"));
    await first.unmount();
    const s = (screen = await mount2(<SkillImportFlow scope={TASK} context={context} onClose={() => {}} />));
    expect(s.has("claude-ext-skills-import-reading")).toBe(true);
    expect(s.get("claude-ext-skills-import-git").props.value).toBe("https://example.com/team/kit.git");
    refuse(refusal("Not a repository", "invalid"));
    await untilShown("the refusal is shown", () => s.has("claude-ext-skills-import-error"));
    expect(s.get("claude-ext-skills-import-git").props.value).toBe("https://example.com/team/kit.git");
  });

  test("a skill's SKILL.md is shown as written, never as Markdown", async () => {
    const s = (screen = await mount2(<SkillImportReview {...props()} />));
    await s.press("claude-ext-skills-import-read-notes");
    const text = s.get("claude-ext-skills-import-text-notes");
    expect(textOf(text)).toContain("Write **notes**.");
    expect(textOf(text)).toContain("# notes");
  });
});
