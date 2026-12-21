// No DOM here: what is drawn is checked as static markup over a seeded list, a row's controls by calling what it was given, and the
// switch's state with its effects on ink's renderer (as in `lib/claude-ext-store.test.ts`). The wiring between them is checked on the
// whole tab, mounted in the Servers tab's test host.
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Text } from "ink";
import { render } from "ink-testing-library";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import type { ExtContext, ExtScope, ExtSettingsResult, Overview, SkillRow, SkillsResponse, SkillState } from "../../../shared/claude-ext.ts";
import { api, ClaudeExtApiError } from "@/lib/api";
import { __forTest, answerClaudeExtReplace, getClaudeExtState, isClaudeExtBusy, useClaudeExt, type ClaudeExtReadState } from "@/lib/claude-ext-store";
import { ApiTransitError } from "@/lib/net-retry";
import { mount as mountScreen, until as happens, type Screen } from "./servers-test-host.ts";
import { __skillImportsForTest } from "./SkillImportFlow.tsx";
import { filterSkills, SkillRowView, SkillsTab, skillRowKeys, stackSwitchNote, useSkillSwitches, type SkillRowViewProps } from "./SkillsTab.tsx";

const TASK: ExtScope = { task: "t1" };
const context = (over: Partial<ExtContext> = {}): ExtContext => ({
  harnessId: "h1", harnessLabel: "Claude", email: null, taskId: "t1", answeredBy: "live", project: "listed", scopes: ["user", "local", "project"],
  turnOpen: false, hasConversation: false, claudeVersion: "2.1.350", stack: null, ...over,
});
const skill = (over: Partial<SkillRow> = {}): SkillRow => ({
  name: "notes", displayName: "notes", description: "Writes release notes", source: "user", sourceLabel: "All my projects", state: "on", tokens: 120,
  path: "/home/me/.claude/skills/notes", stateScope: "user", actions: ["set-state", "open"], ...over,
});
const pluginSkill = skill({ name: "kit:lint", displayName: "kit:lint", source: "plugin", sourceLabel: "The plugin kit", path: null, actions: [], description: "Checks style" });
const response = (skills: SkillRow[], over: Partial<SkillsResponse> = {}): SkillsResponse => ({ context: context(), skills, problems: [], ...over });
const overview = (over: Partial<Overview> = {}): Overview => ({
  session: "live", supported: true, pending: [], attention: [], asks: [], quiet: 0, waitingChanges: 0, restart: null,
  strict: null, holdOff: false, violations: [], ...over,
});

const toasts = { error: spyOn(toast, "error"), warning: spyOn(toast, "warning"), success: spyOn(toast, "success") };
const setState = spyOn(api, "setClaudeExtSkillState");
const reveal = spyOn(api, "revealPath");
const harnesses = spyOn(api, "listHarnesses");
const previewImport = spyOn(api, "previewClaudeExtSkillImport");
beforeEach(() => {
  __forTest.reset();
  __skillImportsForTest.reset();
  harnesses.mockReset().mockImplementation(async () => ({ harnesses: [{ id: "h1", label: "Claude" }, { id: "h0", label: "Main" }] }) as unknown as Awaited<ReturnType<typeof api.listHarnesses>>);
  for (const t of Object.values(toasts)) t.mockReset().mockImplementation(() => 0);
  setState.mockReset();
  reveal.mockReset().mockImplementation(async ({ path }) => ({ revealed: true, path }));
});
afterEach(() => {
  __forTest.reset();
  __skillImportsForTest.reset();
});
afterAll(() => {
  for (const t of Object.values(toasts)) t.mockRestore();
  setState.mockRestore();
  reveal.mockRestore();
  harnesses.mockRestore();
  previewImport.mockRestore();
});

function tab(read: Partial<ClaudeExtReadState<SkillsResponse>>, o: Overview | null = overview()): string {
  __forTest.seedRead(TASK, "skills", read);
  return renderToStaticMarkup(<SkillsTab scope={TASK} overview={o} intent={null} onIntentDone={() => {}} />);
}
const openTag = (html: string, testId: string): string => {
  const tag = new RegExp(`<[a-z]+[^>]*data-testid="${testId}"[^>]*>`).exec(html)?.[0];
  if (!tag) throw new Error(`no ${testId}`);
  return tag;
};

describe("the Skills tab", () => {
  test("a row shows its name, what it is for, its source and the three-way switch", () => {
    const html = tab({ data: response([skill({ state: "user-invocable-only" })]) });
    expect(openTag(html, "claude-ext-skills-row-notes")).toContain('data-state="user-invocable-only"');
    expect(html).toContain("Writes release notes");
    expect(html).toContain("All my projects");
    expect(html).toContain("120 tokens");
    const radios = [...html.matchAll(/<button[^>]*role="radio"[^>]*aria-checked="(\w+)"[^>]*>.*?truncate">([^<]+)</g)].map((m) => `${m[2]}:${m[1]}`);
    expect(radios).toEqual(["On:false", "Only me:true", "Off:false"]);
    expect(html).not.toContain("claude-ext-skills-name-only-notes");
    expect(openTag(html, "claude-ext-skills-open-notes")).toContain('aria-label="Open the folder of notes"');
  });

  test("name-only has its own label, and none of the three is selected", () => {
    const html = tab({ data: response([skill({ state: "name-only" })]) });
    expect(html).toContain('data-testid="claude-ext-skills-name-only-notes">Name only</span>');
    expect(html).not.toContain('aria-checked="true"');
    expect(openTag(html, "claude-ext-skills-state-notes")).toContain("Now: name only");
  });

  test("a skill of a plugin or the organization cannot be switched, and says why", () => {
    const html = tab({ data: response([pluginSkill, skill({ name: "policy", displayName: "policy", source: "managed", path: null, actions: [] })]) });
    expect(openTag(html, "claude-ext-skills-state-kit:lint-off")).toMatch(/ disabled=""/);
    expect(html).toContain("Switch the plugin on or off in Plugins.");
    expect(html).toContain("Your organization decides this.");
    expect(html).not.toContain("claude-ext-skills-open-");
  });

  test("a skill from the claude.ai account is labelled so, has no switch and no folder, and says why", () => {
    const html = tab({
      data: response([skill({ name: "brand", displayName: "brand", source: "synced", sourceLabel: "From your claude.ai account", path: null, actions: [], stateScope: "user" })]),
    });
    expect(html).toContain("From your claude.ai account");
    expect(html).toContain("It comes from your claude.ai account, so it cannot be changed here.");
    expect(openTag(html, "claude-ext-skills-state-brand-off")).toMatch(/ disabled=""/);
    expect(html).not.toContain("claude-ext-skills-open-brand");
  });

  test("a skill in a folder inside the repository says in plain words why it cannot be switched or opened", () => {
    const html = tab({ data: response([skill({ name: "web:deploy", displayName: "web:deploy", source: "project", sourceLabel: "This repository", path: null, actions: [] })]) });
    expect(html).toContain("It is in a folder inside the repository, which Agetor cannot switch or open.");
    expect(html).not.toContain("This skill can&#x27;t be switched here.");
    expect(openTag(html, "claude-ext-skills-state-web:deploy-off")).toMatch(/ disabled=""/);
  });

  test("says where a switch is stored when it is not the account's file", () => {
    expect(tab({ data: response([skill({ stateScope: "local" })]) })).toContain("Applies to this repository only");
    expect(tab({ data: response([skill({ stateScope: "project" })]) })).toContain("shared settings");
    expect(tab({ data: response([skill()]) })).not.toContain("Applies to this repository only");
  });

  test("loading, an empty list and a failed read each say so", () => {
    expect(tab({ loading: true })).toContain("Loading skills…");
    const empty = tab({ data: response([]) });
    expect(empty).toContain("No skills yet.");
    expect(empty).not.toContain("Loading skills…");
    const failed = tab({ error: new Error("the account is gone") });
    expect(failed).toContain("The skills could not be read");
    expect(failed).toContain("the account is gone");
    expect(failed).toContain('data-testid="claude-ext-skills-retry"');
    expect(failed).not.toContain("No skills yet.");
  });

  test("a list that could not be read again stays, marked as old", () => {
    const html = tab({ data: response([skill()]), error: new Error("no answer") });
    expect(html).toContain("claude-ext-skills-row-notes");
    expect(html).toContain("this list may be old");
  });

  test("a session of an older build: everything that changes something is off, with the reason", () => {
    const html = tab({ data: response([skill()], { context: context({ answeredBy: "files" }) }) }, overview({ supported: false }));
    expect(html).toContain("Restart session to manage skills");
    for (const id of ["create", "import", "reload", "state-notes-on"]) expect(openTag(html, `claude-ext-skills-${id}`)).toMatch(/ disabled=""/);
    const reasonId = / id="([^"]+)"/.exec(openTag(html, "claude-ext-skills-unsupported"))![1];
    expect(openTag(html, "claude-ext-skills-create")).toContain(`aria-describedby="${reasonId}"`);
    // Looking is still possible.
    expect(openTag(html, "claude-ext-skills-open-notes")).not.toContain("disabled=");
    expect(tab({ data: response([skill()]) })).not.toMatch(/claude-ext-skills-create"[^>]*disabled=""/);
  });

  test("says what is missing from the list: no project, no answer from Claude, a settings file it could not read", () => {
    const html = tab({
      data: response([skill()], {
        context: context({ project: "untrusted", answeredBy: "files" }),
        problems: [{ path: "/repo/.claude/settings.json", code: "ext-settings-unparsable" }, { path: "/repo/.claude/settings.local.json", code: "ext-settings-symlink" }],
      }),
    });
    expect(html).toContain("Trust this folder first");
    expect(html).toContain("Claude did not answer");
    expect(html).toContain("/repo/.claude/settings.json");
    expect(html).toContain("is a link");
    expect(tab({ data: response([skill()]) })).not.toContain("Claude did not answer");
  });

  test("a place Agetor could not find is named as unknown, not as a file that could not be read", () => {
    const html = tab({ data: response([skill()], { problems: [{ path: "/repo/.claude/settings.local.json", code: "ext-settings-unknown-location" }] }) });
    expect(html).toContain("could not tell where Claude keeps");
    expect(html).not.toContain("could not be read");
  });

  test("a 200-character name is cut with its whole text in the title, and hidden characters are written out", () => {
    const long = "n".repeat(200);
    const html = tab({ data: response([skill({ name: long, displayName: long })]) });
    expect(html).toContain(`truncate text-sm font-medium" title="${long}"`);
    expect(tab({ data: response([skill({ displayName: "safe\u202ename" })]) })).toContain("safe\\u202ename");
  });

  test("the import button says what became of an import that was left", async () => {
    expect(tab({ data: response([]) })).toContain("Import…");
    __forTest.seed({ busy: new Map([["task:t1 skill-import-preview", 1]]) });
    expect(tab({ data: response([]) })).toContain("Import (reading files…)");
    __forTest.seed({ busy: new Map() });
    // A look that ended while the form was closed.
    let expiresAt = Date.now() + 60_000;
    previewImport.mockReset().mockImplementation(async () => ({ previewId: "p", source: "/s", skills: [], skipped: [], files: [], expiresAt }));
    await lookOnce();
    expect(tab({ data: response([]) })).toContain("Import (files ready)");
    __skillImportsForTest.reset();
    expiresAt = Date.now() - 1;
    await lookOnce();
    expect(tab({ data: response([]) })).toContain("Import…");
  });
});

/** One look at an import of TASK, through the flow, which is then closed. */
async function lookOnce(): Promise<void> {
  const { useSkillImport } = await import("./SkillImportFlow.tsx");
  let flow!: ReturnType<typeof useSkillImport>;
  function Probe() {
    flow = useSkillImport(TASK, () => {});
    return <Text>-</Text>;
  }
  const app = render(<Probe />);
  await flow.look({ path: "/s" });
  app.unmount();
}

describe("the search", () => {
  test("every word has to be somewhere in the row: name, description or source", () => {
    const rows = [skill(), pluginSkill];
    expect(filterSkills(rows, "")).toEqual(rows);
    expect(filterSkills(rows, "RELEASE notes").map((s) => s.name)).toEqual(["notes"]);
    expect(filterSkills(rows, "plugin").map((s) => s.name)).toEqual(["kit:lint"]);
    expect(filterSkills(rows, "notes nothing")).toEqual([]);
  });
});

/** The element with this property among what a component without hooks returned. */
function elementWith(node: ReactNode, prop: string, value: unknown): ReactElement<Record<string, unknown>> {
  const look = (n: ReactNode): ReactElement<Record<string, unknown>> | null => {
    if (Array.isArray(n)) {
      for (const child of n as ReactNode[]) {
        const hit = look(child);
        if (hit) return hit;
      }
      return null;
    }
    if (!isValidElement<Record<string, unknown>>(n)) return null;
    return n.props[prop] === value ? n : look(n.props.children as ReactNode);
  };
  const hit = look(node);
  if (!hit) throw new Error(`nothing with ${prop}=${String(value)}`);
  return hit;
}

describe("a row's controls", () => {
  test("the switch hands on the chosen state, and Open the folder", () => {
    const got: unknown[] = [];
    const props: SkillRowViewProps = { row: skill(), state: "on", saving: false, blocked: false, onState: (s) => got.push(s), onOpen: (p) => got.push(p) };
    const row = SkillRowView(props);
    (elementWith(row, "testId", "claude-ext-skills-state-notes").props.onChange as (v: string) => void)("off");
    (elementWith(row, "data-testid", "claude-ext-skills-open-notes").props.onClick as () => void)();
    expect(got).toEqual(["off", "/home/me/.claude/skills/notes"]);
  });
});

describe("switching a skill", () => {
  /** A toast's text, which keeps its line breaks. */
  const drawn = ({ description }: { description: ReactElement }): string =>
    renderToStaticMarkup(description).replace(/^<span class="whitespace-pre-line break-words">([^<]*)<\/span>$/, "$1");
  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  async function until(ok: () => boolean): Promise<void> {
    for (let i = 0; i < 500 && !ok(); i++) await settle();
    if (!ok()) throw new Error("it never happened");
  }
  const stored = (over: Partial<ExtSettingsResult> = {}): ExtSettingsResult => ({
    ok: true, waiting: 0, held: false, changed: true, backupId: "b", path: "/f", mirrored: true, writeAccount: "h1", ...over,
  });

  /** The hook over a list whose reading the test ends. */
  function mount(row: SkillRow) {
    const reads: (() => void)[] = [];
    let hook!: ReturnType<typeof useSkillSwitches>;
    const reload = () => new Promise<void>((resolve) => void reads.push(resolve));
    function Probe() {
      hook = useSkillSwitches(TASK, reload);
      return <Text>{hook.stateOf(row)}</Text>;
    }
    const app = render(<Probe />);
    return { app, reads, shown: () => app.lastFrame(), choose: (s: SkillState) => hook.choose(row, s) };
  }

  test("sends the state with the row's own scope, shows it at once, and keeps it until the list was read again", async () => {
    let answer!: (r: ExtSettingsResult) => void;
    setState.mockImplementation(() => new Promise((resolve) => void (answer = resolve)));
    const t = mount(skill({ stateScope: "local" }));
    const done = t.choose("off");
    await until(() => setState.mock.calls.length === 1 && t.shown() === "off");
    expect(setState.mock.calls[0]).toEqual([TASK, "notes", { state: "off", scope: "local" }]);
    answer(stored());
    await until(() => t.reads.length === 1);
    expect(t.shown()).toBe("off");
    t.reads[0]!();
    await done;
    await until(() => t.shown() === "on"); // this probe's row never changes
    expect(toasts.error).not.toHaveBeenCalled();
    expect(toasts.warning).not.toHaveBeenCalled();
    t.app.unmount();
  });

  test("the state it already has sends nothing", async () => {
    const t = mount(skill());
    await t.choose("on");
    expect(setState).not.toHaveBeenCalled();
    t.app.unmount();
  });

  test("two skills of one name, in two scopes, have a switch each", async () => {
    let answer!: (r: ExtSettingsResult) => void;
    setState.mockImplementation(() => new Promise((resolve) => void (answer = resolve)));
    const mine = skill();
    const theirs = skill({ source: "project", stateScope: "local", path: "/repo/.claude/skills/notes" });
    let hook!: ReturnType<typeof useSkillSwitches>;
    function Probe() {
      hook = useSkillSwitches(TASK, async () => {});
      return <Text>{`${hook.stateOf(mine)} ${hook.stateOf(theirs)} ${isClaudeExtBusy(useClaudeExt(), TASK, hook.keyOf(mine))} ${isClaudeExtBusy(useClaudeExt(), TASK, hook.keyOf(theirs))}`}</Text>;
    }
    const app = render(<Probe />);
    const done = hook.choose(theirs, "off");
    await until(() => setState.mock.calls.length === 1);
    await until(() => app.lastFrame() === "on off false true");
    answer(stored());
    await done;
    app.unmount();
  });

  test("two quick choices are stored in order, and the first one's end does not take the second away", async () => {
    const answers: (() => void)[] = [];
    setState.mockImplementation(() => new Promise((resolve) => void answers.push(() => resolve(stored()))));
    const t = mount(skill());
    const first = t.choose("user-invocable-only");
    await until(() => t.shown() === "user-invocable-only");
    const second = t.choose("off");
    await until(() => t.shown() === "off" && answers.length === 1);
    answers[0]!();
    await until(() => answers.length === 2 && t.reads.length === 1);
    t.reads[0]!();
    await first;
    await settle();
    expect(t.shown()).toBe("off");
    answers[1]!();
    await until(() => t.reads.length === 2);
    t.reads[1]!();
    await second;
    expect(setState.mock.calls.map((c) => c[2].state)).toEqual(["user-invocable-only", "off"]);
    t.app.unmount();
  });

  test("a refusal is told in the server's words, offers the file it is about, and the switch goes back", async () => {
    const error = "settings.json is a symbolic link";
    setState.mockImplementation(() => Promise.reject(new ClaudeExtApiError(error, 409, { error, code: "ext-settings-symlink", path: "/a/settings.json" })));
    const t = mount(skill());
    const done = t.choose("off");
    await until(() => t.reads.length === 1);
    t.reads[0]!();
    await done;
    await until(() => t.shown() === "on");
    expect(toasts.error).toHaveBeenCalledTimes(1);
    const [title, options] = toasts.error.mock.calls[0]! as unknown as [string, { description: ReactElement; action: { onClick: () => void } }];
    expect(title).toBe("Couldn't switch notes to “Off”");
    expect(renderToStaticMarkup(options.description)).toContain(error);
    options.action.onClick();
    expect(reveal.mock.calls[0]).toEqual([{ path: "/a/settings.json" }]);
    t.app.unmount();
  });

  test("a switch asked on a backup account that its account does not hold yet says where it changed, and who lacks it", async () => {
    expect(await stackSwitchNote({ mirrored: true, writeAccount: "h0" }, context())).toBeNull();
    expect(await stackSwitchNote({ mirrored: false, writeAccount: null }, context())).toBeNull();
    expect(await stackSwitchNote({ mirrored: false, writeAccount: "h0" }, context())).toBe(
      "It changed on Main, the stack’s first account. Claude and the stack’s other accounts do not have it yet.",
    );
    expect(await stackSwitchNote({ mirrored: false, writeAccount: "h1" }, context())).toBe("It changed on Claude. The stack’s other accounts do not have it yet.");
    harnesses.mockImplementation(() => Promise.reject(new Error("no list")));
    expect(await stackSwitchNote({ mirrored: false, writeAccount: "h9" }, context())).toBe(
      "It changed on h9, the stack’s first account. Claude and the stack’s other accounts do not have it yet.",
    );
  });

  test("the toast of a switch the asked account does not hold yet stays until it is closed, with what else is left to do", async () => {
    setState.mockImplementation(async () => stored({ mirrored: false, writeAccount: "h0" }));
    const reads: (() => void)[] = [];
    let hook!: ReturnType<typeof useSkillSwitches>;
    function Probe() {
      hook = useSkillSwitches(TASK, () => new Promise<void>((resolve) => void reads.push(resolve)), context());
      return <Text>-</Text>;
    }
    const app = render(<Probe />);
    const done = hook.choose(skill(), "off");
    await until(() => reads.length === 1);
    reads[0]!();
    await done;
    const [title, options] = toasts.warning.mock.calls[0]! as unknown as [string, { description: ReactElement; duration: number }];
    expect(title).toBe("notes was switched to “Off”, but not yet on every account");
    expect(drawn(options)).toBe("It changed on Main, the stack’s first account. Claude and the stack’s other accounts do not have it yet.");
    expect(options.duration).toBe(Infinity);
    app.unmount();
  });

  test("a switch the stack's copy did not bring everywhere says it once, in the core's words when it gave some", async () => {
    const note = "Backup did not get it: it kept its own switch of notes.";
    const kept = [{ harnessId: "h2", label: "Backup", kind: "skill" as const, text: "notes" }];
    for (const [answer, said] of [
      [stored({ mirrored: false, writeAccount: "h1", kept, note }), note],
      // No sentence from the core: the tab's own, with what was kept.
      [stored({ mirrored: false, writeAccount: "h1", kept }), "It changed on Claude. The stack’s other accounts do not have it yet. Backup kept its own skill notes."],
    ] as const) {
      toasts.warning.mockClear();
      setState.mockImplementation(async () => answer);
      const t = mount(skill());
      const done = t.choose("off");
      await until(() => t.reads.length === 1);
      t.reads[0]!();
      await done;
      const [title, options] = toasts.warning.mock.calls[0]! as unknown as [string, { description: ReactElement; duration: number }];
      expect(title).toBe("notes was switched to “Off”, but not yet on every account");
      expect([drawn(options), options.duration]).toEqual([said, Infinity]);
      t.app.unmount();
    }
  });

  test("a switch the user declined, for what the stack's other accounts would lose, is not told", async () => {
    setState.mockImplementation(() =>
      Promise.reject(
        new ClaudeExtApiError("It replaces", 409, {
          error: "It replaces", code: "ext-stack-replaces", replaces: [{ harnessId: "h2", label: "Second", kind: "skill", text: "notes" }], accept: "a1",
        }),
      ),
    );
    const t = mount(skill());
    const done = t.choose("off");
    await until(() => getClaudeExtState().replace.length > 0);
    answerClaudeExtReplace(getClaudeExtState().replace[0]!.id, false);
    await until(() => t.reads.length === 1);
    t.reads[0]!();
    await done;
    expect(toasts.error).not.toHaveBeenCalled();
    expect(toasts.warning).not.toHaveBeenCalled();
    await until(() => t.shown() === "on");
    t.app.unmount();
  });

  test("a switch with something to know says that it is saved, and what to know, never that something is left to do", async () => {
    // The core's note may name another file that decides, or tell only what happened: the title is true of both.
    for (const note of ["The change is stored, but Claude goes by another file. Change it there too", "First had this already. It was copied to Backup now."]) {
      toasts.warning.mockClear();
      setState.mockImplementation(async () => stored({ note }));
      const t = mount(skill());
      const done = t.choose("off");
      await until(() => t.reads.length === 1);
      t.reads[0]!();
      await done;
      expect(toasts.warning).toHaveBeenCalledTimes(1);
      const [title, options] = toasts.warning.mock.calls[0]! as unknown as [string, { description: ReactElement; duration: number }];
      expect([title, drawn(options), options.duration]).toEqual(["notes: the switch is saved", note, Infinity]);
      t.app.unmount();
    }
  });
});

describe("the rows' keys", () => {
  test("say what a row is, so a row keeps its key when one above it leaves the list", () => {
    const mine = skill({ name: "notes", source: "user", sourceLabel: "All my projects" });
    const theirs = skill({ name: "notes", source: "project", sourceLabel: "This repository", path: "/repo/.claude/skills/notes" });
    const other = skill({ name: "alpha", path: "/home/me/.claude/skills/alpha" });
    const all = skillRowKeys([other, mine, theirs]);
    expect(new Set(all).size).toBe(3);
    // The search took away the rows above: the one left keeps its key.
    expect(skillRowKeys([theirs])).toEqual([all[2]!]);
    expect(skillRowKeys([mine, theirs])).toEqual([all[1]!, all[2]!]);
  });
});

describe("the mounted tab", () => {
  const spies = {
    list: spyOn(api, "listClaudeExtSkills"),
    create: spyOn(api, "createClaudeExtSkill"),
    reload: spyOn(api, "reloadClaudeExtSkills"),
    preview: previewImport,
    install: spyOn(api, "importClaudeExtSkills"),
  };
  let skills: SkillRow[];
  let s: Screen;
  beforeEach(async () => {
    skills = [skill({ stateScope: "local" }), skill({ name: "other", displayName: "other" })];
    for (const spy of Object.values(spies)) spy.mockReset();
    spies.list.mockImplementation(async () => response(structuredClone(skills)));
    s = await mountScreen(<SkillsTab scope={TASK} overview={overview()} intent={null} onIntentDone={() => {}} />);
    await happens("the list was read", () => s.has("claude-ext-skills-list"));
  });
  afterEach(() => s.unmount());
  afterAll(() => {
    for (const spy of Object.values(spies)) spy.mockRestore();
  });
  const shownState = (name: string) => s.get(`claude-ext-skills-row-${name}`).props["data-state"];
  const titles = (kind: keyof typeof toasts) => toasts[kind].mock.calls.map((c) => c[0] as string);

  test("a press on the switch is stored for that skill, and the list then says it", async () => {
    setState.mockImplementation(async (_scope, name, { state }) => {
      skills = skills.map((k) => (k.name === name ? { ...k, state } : k));
      return { ok: true, waiting: 0, held: false, changed: true, backupId: "b", path: "/f", mirrored: true, writeAccount: "h1" };
    });
    await s.press("claude-ext-skills-state-notes-off");
    await happens("the change was sent", () => setState.mock.calls.length === 1);
    expect(setState.mock.calls[0]).toEqual([TASK, "notes", { state: "off", scope: "local" }]);
    await happens("the list was read again", () => spies.list.mock.calls.length > 1);
    await happens("the row is off", () => shownState("notes") === "off");
    expect(shownState("other")).toBe("on");
  });

  test("a switch whose answer was lost is not called a failure", async () => {
    setState.mockImplementation(() => Promise.reject(new ApiTransitError("in transit")));
    await s.press("claude-ext-skills-state-notes-off");
    await happens("it was told", () => toasts.error.mock.calls.length === 1);
    expect(titles("error")).toEqual(["The skill notes may or may not have been switched to “Off”."]);
  });

  test("Open shows the folder of its row", async () => {
    await s.press("claude-ext-skills-open-notes");
    expect(reveal.mock.calls).toEqual([[{ path: "/home/me/.claude/skills/notes" }]]);
  });

  test("Reload asks Claude and tells the count; a refusal and a lost answer are told apart", async () => {
    spies.reload.mockImplementation(async () => ({ ok: true, waiting: 0, held: false, count: 7 }));
    await s.press("claude-ext-skills-reload");
    await happens("it was told", () => toasts.success.mock.calls.length === 1);
    expect(titles("success")).toEqual(["Claude has 7 skills"]);
    spies.reload.mockImplementation(() => Promise.reject(new ClaudeExtApiError("no", 409, { error: "no", code: "invalid" })));
    await s.press("claude-ext-skills-reload");
    await happens("the refusal was told", () => toasts.error.mock.calls.length === 1);
    spies.reload.mockImplementation(() => Promise.reject(new ApiTransitError("in transit")));
    await s.press("claude-ext-skills-reload");
    await happens("the lost answer was told", () => toasts.error.mock.calls.length === 2);
    expect(titles("error")).toEqual(["Couldn't reload the skills", "The skills may or may not have been reloaded."]);
  });

  for (const [picked, scope] of [[null, "user"], ["project", "project"]] as const) {
    test(`an import goes ${picked ? "to the project when that was picked" : "to all projects unless another place was picked"}`, async () => {
      spies.preview.mockImplementation(async () => ({
        previewId: "p1", source: "/src/notes", skills: [{ name: "kit", description: "", folder: "", text: "---\nname: kit\n---\n", turnsOn: [] }], skipped: [],
        files: [{ path: "SKILL.md", size: 1, executable: false, script: false }], expiresAt: Date.now() + 600_000,
      }));
      spies.install.mockImplementation(async () => ({ ok: true, waiting: 0, held: false, names: ["kit"] }));
      await s.press("claude-ext-skills-import");
      await s.type("claude-ext-skills-import-folder", "/src/notes");
      await s.submit("claude-ext-skills-import-form");
      await happens("the files are shown", () => s.has("claude-ext-skills-import-review"));
      expect(spies.preview.mock.calls).toEqual([[TASK, { path: "/src/notes" }, { signal: expect.any(AbortSignal) }]]);
      if (picked) await s.press(`claude-ext-skills-import-scope-${picked}`);
      expect(spies.install).not.toHaveBeenCalled();
      await s.press("claude-ext-skills-import-submit");
      await happens("the list is back", () => s.has("claude-ext-skills-list"));
      expect(spies.install.mock.calls).toEqual([[TASK, { previewId: "p1", scope, names: ["kit"] }]]);
    });
  }

  test("a new skill is written where it was picked to be", async () => {
    spies.create.mockImplementation(async (_scope, { name }) => ({ ok: true, waiting: 0, held: false, name, path: `/repo/.claude/skills/${name}` }));
    await s.press("claude-ext-skills-create");
    await s.type("claude-ext-skills-create-name", "kit");
    await s.type("claude-ext-skills-create-description", "Builds kits");
    await s.type("claude-ext-skills-create-body", "Do it.");
    await s.press("claude-ext-skills-create-scope-project");
    await s.submit("claude-ext-skills-create-form");
    await happens("the list is back", () => s.has("claude-ext-skills-list"));
    expect(spies.create.mock.calls).toEqual([[TASK, { name: "kit", description: "Builds kits", body: "Do it.", scope: "project" }]]);
  });

  test("a skill whose creation fails after the tab was left is told by a toast, lost answers as such", async () => {
    let fail!: (e: unknown) => void;
    spies.create.mockImplementation(() => new Promise((_, reject) => void (fail = reject)));
    await s.press("claude-ext-skills-create");
    await s.type("claude-ext-skills-create-name", "kit");
    await s.type("claude-ext-skills-create-description", "Builds kits");
    await s.submit("claude-ext-skills-create-form");
    await happens("it was sent", () => spies.create.mock.calls.length === 1);
    await s.unmount();
    fail(new ApiTransitError("in transit"));
    await happens("it was told", () => toasts.error.mock.calls.length === 1);
    expect(titles("error")).toEqual(["The skill kit may or may not have been created."]);
  });
});
