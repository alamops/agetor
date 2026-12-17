import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { EXT_MASK, HOOK_EVENT_CATALOG, mergeMaskedHook, type ExtConfigScope, type HookEventInfo, type HookRow } from "../../../shared/claude-ext.ts";
import { HookConfirmBody, hookDraftOf, hookEntryOf, HookFormView, type HookDraft, type HookFormViewProps } from "./HookForm.tsx";

const EVENTS: HookEventInfo[] = [
  { name: "PreToolUse", summary: "Before a tool runs", supportsMatcher: true },
  { name: "Stop", summary: "", supportsMatcher: false },
  { name: "BrandNew", summary: "Only this version has it", supportsMatcher: true },
];
const ALL: ExtConfigScope[] = ["user", "local", "project"];
const noop = () => {};
const row = (config: Record<string, unknown>, over: Partial<HookRow> = {}): HookRow => ({
  event: "PreToolUse", matcher: "Bash", config, source: "local", sourceLabel: "Only me, this repository", path: "/repo/.claude/settings.local.json",
  type: typeof config.type === "string" ? config.type : "command", text: "x", actions: ["edit", "remove"], ...over,
});
const draft = (over: Partial<HookDraft>): HookDraft => ({ ...hookDraftOf(null), event: "PreToolUse", ...over });
const entry = (d: HookDraft, original: HookRow | null = null) => {
  const r = hookEntryOf(d, original, EVENTS);
  if (!("entry" in r)) throw new Error(`not valid: ${JSON.stringify(r.errors)}`);
  return r.entry;
};
const errors = (d: HookDraft, original: HookRow | null = null) => {
  const r = hookEntryOf(d, original, EVENTS);
  return "errors" in r ? r.errors : {};
};
const form = (over: Partial<HookFormViewProps> = {}) =>
  renderToStaticMarkup(
    <HookFormView original={null} draft={hookDraftOf(null)} errors={{}} events={EVENTS} allowed={ALL} busy={false} onChange={noop} onSubmit={noop} onCancel={noop} {...over} />,
  );

describe("what is stored", () => {
  test("a new hook: its type, its text, a time limit as a number, and the other options", () => {
    expect(entry(draft({ matcher: " Bash ", command: "./check.sh", timeout: "1.5", more: '{"async": true}' }))).toEqual({
      event: "PreToolUse", matcher: "Bash", config: { type: "command", command: "./check.sh", timeout: 1.5, async: true },
    });
  });

  test("opened and saved without a change, a hook of every type comes back as it was, with the order of its keys", () => {
    const configs: Record<string, unknown>[] = [
      { command: "a\n b ", timeout: 5, type: "command", args: ["x"], futureKey: { deep: [1] } },
      { type: "prompt", prompt: "p", model: "m" },
      { type: "agent", prompt: "p" },
      { type: "http", url: `https://example.com/?k=${EXT_MASK}`, headers: { Authorization: EXT_MASK } },
      { type: "mcp_tool", tool: "t", server: "s", input: { a: 1 } },
      { type: "from-the-future", anything: true, command: "kept" },
      { type: "command", command: "c", timeout: "ten" },
    ];
    for (const config of configs) {
      const original = row(config, { matcher: " odd " });
      const made = entry(hookDraftOf(original), original);
      expect(JSON.stringify(made)).toBe(JSON.stringify({ event: "PreToolUse", matcher: " odd ", config }));
    }
  });

  test("a masked header that was left alone keeps the stored value", () => {
    const stored = { type: "http", url: "https://example.com/a", headers: { Authorization: "Bearer abc" } };
    const shown = row({ ...stored, headers: { Authorization: EXT_MASK } });
    const next = entry({ ...hookDraftOf(shown), url: "https://example.com/b" }, shown);
    expect(mergeMaskedHook(stored, next.config)).toEqual({ ...stored, url: "https://example.com/b" });
  });

  test("another type leaves the old type's text behind", () => {
    const original = row({ type: "command", command: "c" });
    expect(entry({ ...hookDraftOf(original), type: "prompt", prompt: "p" }, original).config).toEqual({ type: "prompt", prompt: "p" });
  });

  test("a matcher typed before the event changed to one without matchers is not stored", () => {
    expect(entry(draft({ event: "Stop", matcher: "Bash", command: "c" })).matcher).toBe("");
    const original = row({ type: "command", command: "c" });
    expect(entry({ ...hookDraftOf(original), event: "Stop" }, original).matcher).toBe("");
  });

  test("a matcher the form cannot show stays when something else is changed", () => {
    const original = row({ type: "command", command: "c" }, { event: "Stop", matcher: "Odd" });
    expect(entry({ ...hookDraftOf(original), command: "d" }, original)).toEqual({ event: "Stop", matcher: "Odd", config: { type: "command", command: "d" } });
  });

  test("what is missing or wrong is said at its field, and nothing is made", () => {
    expect(Object.keys(errors(hookDraftOf(null)))).toEqual(["event", "command"]);
    expect(Object.keys(errors(draft({ type: "mcp_tool", server: "s" })))).toEqual(["tool"]);
    expect(Object.keys(errors(draft({ command: "c", timeout: "0" })))).toEqual(["timeout"]);
    for (const more of ["[1]", "{", "3", "null"]) expect(Object.keys(errors(draft({ command: "c", more })))).toEqual(["more"]);
    expect(errors(draft({ command: "c", more: '{"command": "other"}' })).more).toContain("“command”");
    expect(errors(draft({ command: "c", more: '{"type": "http"}' })).more).toContain("“type”");
  });
});

describe("the form", () => {
  const shows = (markup: string, id: string) => markup.includes(`data-testid="claude-ext-hooks-form-${id}"`);

  test("the matcher field is there only for an event that takes one", () => {
    expect(shows(form(), "matcher")).toBe(false);
    expect(shows(form({ draft: draft({}) }), "matcher")).toBe(true);
    expect(shows(form({ draft: draft({ event: "Stop" }) }), "matcher")).toBe(false);
    expect(shows(form({ draft: draft({ event: "Unlisted" }) }), "matcher")).toBe(true);
    // The catalog decides, not the list built into the app.
    const turned = EVENTS.map((e) => ({ ...e, supportsMatcher: !e.supportsMatcher }));
    expect(shows(form({ draft: draft({ event: "Stop" }), events: turned }), "matcher")).toBe(true);
    expect(shows(form({ draft: draft({}), events: turned }), "matcher")).toBe(false);
  });

  test("the events offered are the catalog's, with the hook's own when it is not in it", () => {
    const items = (over: Partial<HookFormViewProps>) => {
      const shell = HookFormView({ original: null, draft: hookDraftOf(null), errors: {}, events: EVENTS, allowed: ALL, busy: false, onChange: noop, onSubmit: noop, onCancel: noop, ...over });
      const picker = (shell.props.children as { props: { name?: string; items: { value: string }[] } }[]).find((c) => c?.props?.name === "event")!;
      return picker.props.items.map((i) => i.value);
    };
    expect(items({})).toEqual(["PreToolUse", "Stop", "BrandNew"]);
    expect(items({ events: HOOK_EVENT_CATALOG })).toHaveLength(HOOK_EVENT_CATALOG.length);
    expect(items({ draft: draft({ event: "Gone" }) })).toEqual(["Gone", "PreToolUse", "Stop", "BrandNew"]);
  });

  test("each type has its own fields", () => {
    const fields = (type: string) => ["command", "prompt", "url", "server", "tool"].filter((f) => shows(form({ draft: draft({ type }) }), f));
    expect(["command", "prompt", "agent", "http", "mcp_tool", "unknown"].map(fields)).toEqual([["command"], ["prompt"], ["prompt"], ["url"], ["server", "tool"], []]);
  });

  test("a time limit that is no number is reported, not dropped", () => {
    expect(Object.keys(errors(draft({ command: "c", timeout: "1o" })))).toEqual(["timeout"]);
    // A number input would report it as empty.
    expect(form()).not.toContain('type="number"');
  });

  test("a changed hook stays in its file; a new one asks where to keep it", () => {
    const original = row({ type: "command", command: "c" });
    const edit = form({ original, draft: hookDraftOf(original) });
    expect(edit).toContain("/repo/.claude/settings.local.json");
    expect(shows(edit, "scope")).toBe(false);
    expect(shows(form(), "scope")).toBe(true);
  });

  test("the mask is explained only where there is one", () => {
    const original = row({ type: "http", url: "https://example.com", headers: { X: EXT_MASK } });
    expect(form({ original, draft: hookDraftOf(original) })).toContain("leave it to keep the value");
    expect(form()).not.toContain("leave it to keep the value");
  });

  test("every field has a label, and an error is tied to its field", () => {
    const markup = form({ draft: draft({ type: "mcp_tool" }), errors: { event: "Choose an event.", tool: "This is needed." } });
    const controls = [...markup.matchAll(/<(?:input|textarea)[^>]* id="([^"]+)"/g)].map((m) => m[1]!);
    expect(controls.length).toBeGreaterThan(3);
    for (const id of [...controls, "claude-ext-hooks-form-event-control", "claude-ext-hooks-form-type-control"]) expect(markup).toContain(`for="${id}"`);
    expect(markup).toMatch(/<button[^>]*id="claude-ext-hooks-form-event-control"[^>]*aria-describedby="[^"]*claude-ext-hooks-form-event-control-error"/);
  });
});

describe("the confirmation", () => {
  const body = (config: Record<string, unknown>, over = {}) =>
    renderToStaticMarkup(<HookConfirmBody entry={{ event: "PreToolUse", matcher: "Bash", config, ...over }} path="/repo/s.json" />);

  test("the whole command, line by line, and every other setting", () => {
    const long = `first\n${"x".repeat(5000)}`;
    const markup = body({ type: "command", command: long, args: ["--force"] });
    expect(markup).toContain(long);
    expect(markup).toContain("This has 2 lines and 5006 characters. Scroll to read all of it.");
    expect(markup).toContain("--force");
    expect(markup).toContain("with your permissions and without asking");
    expect(markup).toContain("PreToolUse");
    expect(markup).toContain("/repo/s.json");
  });
  test("a short command has no hint to scroll", () => {
    expect(body({ type: "command", command: "./check.sh" })).not.toContain("Scroll to read");
  });
  test("each part has its own box, so a command cannot pass for the other settings", () => {
    const boxes = (markup: string) => [...markup.matchAll(/<pre[^>]*aria-label="([^"]+)"[^>]*>([^<]*)</g)].map((m) => [m[1], m[2]!.replaceAll("&quot;", '"')]);
    expect(boxes(body({ type: "command", command: 'a\n{"async": true}' }))).toEqual([["Only for what matches", "Bash"], ["Command", 'a\n{"async": true}']]);
    expect(boxes(body({ type: "mcp_tool", server: "s", tool: "t", timeout: 5 }))).toEqual([["Only for what matches", "Bash"], ["Server", "s"], ["Tool", "t"], ["Other settings", '{\n  "timeout": 5\n}']]);
  });
  test("a hook without a matcher says nothing about one", () => {
    expect(body({ type: "command", command: "x" }, { matcher: undefined })).not.toContain("match");
  });
  test("a tab is written out, and a run of spaces wraps instead of pushing the rest out of sight", () => {
    const markup = body({ type: "command", command: `a\tb${" ".repeat(300)}c` });
    expect(markup).toContain("a\\u0009b");
    expect(markup).toContain("whitespace-break-spaces");
  });
  test("a character that reorders or hides text is written out", () => {
    const markup = body({ type: "command", command: "echo \u202Eevil" });
    expect(markup).toContain("\\u202e");
    expect(markup).not.toContain("\u202E");
  });
  test("a type Agetor does not know is shown with all its settings", () => {
    expect(body({ type: "from-the-future", anything: "yes" })).toContain("from-the-future");
    expect(body({ type: "from-the-future", anything: "yes" })).toContain("anything");
  });
});
