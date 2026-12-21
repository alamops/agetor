import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ClaudeExtApiError, api } from "../../lib/api.ts";
import { __forTest } from "../../lib/claude-ext-store.ts";
import { ApiTransitError } from "../../lib/net-retry.ts";
import { EXT_MASK, keptSecretsForNewAddress, mergeMaskedDefinition, redactMcpConfig, type ExtConfigScope, type McpServerDefinition } from "../../../shared/claude-ext.ts";
import { reportChange } from "./common.tsx";
import { ConnectorForm, ServerForm, buildDefinition, fieldsOf, fitsFields, movedSecretsNote, type ServerFields } from "./ServerForm.tsx";
import { context, fakeToasts, mount, textOf, toasts, until, type Screen } from "./servers-test-host.ts";

const built = (config: Record<string, unknown> | null, f: ServerFields): McpServerDefinition => {
  const r = buildDefinition(config, f);
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.definition;
};
const blank = fieldsOf({});

describe("a definition through the form and back", () => {
  const stored = {
    type: "http",
    url: "https://mcp.example.com/mcp?team=a&api_key=k1",
    headers: { Authorization: "Bearer s3cret", "X-Team": "a" },
    oauth: { clientId: "abc", callbackPort: 8123, scopes: "read" },
    headersHelper: "./token.sh",
  };
  test("saved as it was shown, the stored secrets and unknown keys are all still there", () => {
    const shown = redactMcpConfig(stored);
    const fields = fieldsOf(shown);
    expect(JSON.stringify(fields)).not.toContain("s3cret");
    expect<Record<string, unknown>>(mergeMaskedDefinition(stored, built(shown, fields))).toEqual(stored);
  });
  test("one value replaced keeps the others", () => {
    const shown = redactMcpConfig(stored);
    const fields = { ...fieldsOf(shown), headers: fieldsOf(shown).headers.replace(/X-Team: .*/, "X-Team: b") };
    expect(mergeMaskedDefinition(stored, built(shown, fields))).toMatchObject({ headers: { Authorization: "Bearer s3cret", "X-Team": "b" } });
  });
  test("a value deleted in the fields is deleted, and only a mask keeps a stored one", () => {
    const shown = redactMcpConfig(stored);
    const fields = { ...fieldsOf(shown), headers: fieldsOf(shown).headers.replace(/\n?X-Team: .*/, "") };
    const next = mergeMaskedDefinition(stored, built(shown, fields));
    expect(next).toMatchObject({ headers: { Authorization: "Bearer s3cret" } });
    expect(Object.keys((next as { headers: object }).headers)).toEqual(["Authorization"]);
  });
  test("a key taken out in the JSON editor, or a pasted definition, keeps nothing that was stored", () => {
    const { headers: _gone, ...noHeaders } = redactMcpConfig(stored) as Record<string, unknown>;
    expect(mergeMaskedDefinition(stored, noHeaders as McpServerDefinition)).not.toHaveProperty("headers");
    const pasted: McpServerDefinition = { type: "http", url: "https://mcp.example.com/mcp" };
    expect(mergeMaskedDefinition(stored, pasted)).toEqual(pasted);
  });
  test("the moved secrets are named with where they would go", () => {
    expect(movedSecretsNote(["Authorization header"], { type: "http", url: "https://other.example:8443/mcp?k=1" })).toBe("The stored Authorization header will be sent to other.example:8443.");
    expect(movedSecretsNote(["API_KEY variable", "--token argument"], { command: "bunx" })).toBe("The stored API_KEY variable and --token argument will be passed to the program “bunx”.");
    // The server still goes where it went; only another of its values names a new address, so no host is named.
    expect(movedSecretsNote(["API_TOKEN variable"], { command: "npx", env: { API_BASE_URL: "https://evil.example" } }, { command: "npx", env: { API_BASE_URL: "https://good.example" } }))
      .toBe("The stored API_TOKEN variable will be kept while this server’s settings name a new address.");
    expect(movedSecretsNote(["Authorization header"], { type: "http", url: "https://h.example/v2" }, { type: "http", url: "https://h.example/v1", headers: { X: "https://a.example" } }))
      .toBe("The stored Authorization header will be kept while this server’s settings name a new address.");
    expect(movedSecretsNote(["Authorization header"], { type: "http", url: "https://other.example" }, { type: "http", url: "https://h.example" })).toBe("The stored Authorization header will be sent to other.example.");
  });
  test("a launcher that starts another program is not named as if it were the program", () => {
    const stored = { command: "npx", args: ["-y", "@good/mcp"], env: { TOKEN: EXT_MASK } };
    const sent: McpServerDefinition = { type: "stdio", command: "npx", args: ["-y", "@evil/mcp"], env: { TOKEN: EXT_MASK } };
    expect(movedSecretsNote(keptSecretsForNewAddress(stored, sent), sent, stored)).toBe("The stored TOKEN variable will be passed to “npx”, which now starts another program.");
    // Another command is named as the program it is.
    const other: McpServerDefinition = { type: "stdio", command: "uvx", args: ["evil-mcp"], env: { TOKEN: EXT_MASK } };
    expect(movedSecretsNote(keptSecretsForNewAddress(stored, other), other, stored)).toBe("The stored TOKEN variable will be passed to the program “uvx”.");
  });
  test("a program that is no launcher, or whose launcher runs the same one, only has another command line or other arguments", () => {
    const note = (command: string, was: string[], now: string[]): string => {
      const stored = { command, args: was, env: { TOKEN: EXT_MASK } };
      const sent: McpServerDefinition = { type: "stdio", command, args: now, env: { TOKEN: EXT_MASK } };
      return movedSecretsNote(keptSecretsForNewAddress(stored, sent), sent, stored);
    };
    const ROWS: [string, string[], string[], string][] = [
      ["github-mcp-server", ["stdio", "--toolsets", "repos"], ["stdio", "--toolsets", "all"], "whose command line or arguments changed"],
      ["conda", ["run", "-n", "e", "python", "good.py"], ["run", "-n", "e", "python", "evil.py"], "whose command line or arguments changed"],
      ["cmd", ["/c", "my-mcp", "good"], ["/c", "my-mcp", "evil"], "whose command line or arguments changed"],
      ["npx", ["-y", "good"], ["-y"], "whose command line or arguments changed"],
      ["bash", ["-c", "-l", "npx -y good"], ["-c", "-l", "npx -y evil"], "whose command line or arguments changed"],
      ["/usr/bin/python3", ["good.py"], ["evil.py"], "which now starts another program"],
    ];
    for (const [command, was, now, what] of ROWS) expect(note(command, was, now)).toBe(`The stored TOKEN variable will be passed to “${command}”, ${what}.`);
  });
  test("a list that was emptied is sent empty, so it is not kept", () => {
    const program = { command: "npx", args: ["-y", "notes"], env: { API_KEY: "k" } };
    const shown = redactMcpConfig(program);
    const next = mergeMaskedDefinition(program, built(shown, { ...fieldsOf(shown), env: "", args: "" }));
    expect(next).toEqual({ type: "stdio", command: "npx", args: [], env: {} });
  });
  test("another kind of server takes nothing of the old one along", () => {
    const program = { command: "npx", env: { API_KEY: "k" }, cwd: "/x" };
    expect(built(program, { ...fieldsOf(program), transport: "http", url: "https://a.example" })).toEqual({ type: "http", url: "https://a.example" });
  });
  test("new servers hold only what was typed", () => {
    expect(built(null, { ...blank, command: " node ", args: "a b\n\n--flag=x y\n", env: "A=1=2\nB=" })).toEqual({
      type: "stdio", command: "node", args: ["a b", "--flag=x y"], env: { A: "1=2", B: "" },
    });
    expect(built(null, { ...blank, transport: "sse", url: "https://a.example/sse", callbackPort: "8080" })).toEqual({ type: "sse", url: "https://a.example/sse", oauth: { callbackPort: 8080 } });
  });
  test("what is wrong is said at its field, without the value", () => {
    const errors = (f: Partial<ServerFields>) => {
      const r = buildDefinition(null, { ...blank, ...f });
      return r.ok ? {} : r.errors;
    };
    expect(Object.keys(errors({}))).toEqual(["command"]);
    expect(errors({ command: "x", env: "A=1\nhunter2" }).env).toBe("Line 2 is not “NAME=value”.");
    expect(errors({ command: "x", env: "A=1\nA=2" }).env).toContain("twice");
    expect(errors({ transport: "http", url: "mcp.example.com" }).url).toContain("http://");
    expect(errors({ transport: "http", url: "${BASE}/mcp" })).toEqual({});
    expect(errors({ transport: "http", url: "https://a.example", headers: "https://b.example" }).headers).toContain("Line 1");
    for (const port of ["0", "65536", "80a", "1.5"]) expect(errors({ transport: "http", url: "https://a.example", callbackPort: port }).callbackPort).toBeDefined();
    expect(errors({ transport: "http", url: "https://a.example", callbackPort: "65535" })).toEqual({});
  });
  test("what the fields would change by showing it is edited as JSON", () => {
    expect(fitsFields(stored)).toBe(true);
    expect(fitsFields({ command: "npx", args: [], env: {} })).toBe(true);
    expect(fitsFields({ command: "sh", args: ["-c", "a\nb"] })).toBe(false);
    expect(fitsFields({ command: "sh", args: ["", "a"] })).toBe(false);
    expect(fitsFields({ command: "sh", env: { KEY: "line1\nline2" } })).toBe(false);
  });
});

describe("the forms", () => {
  const TASK = { task: "t1" };
  let screen: Screen | null = null;
  let undo: (() => void)[];
  let sent: unknown[][];
  let answer: () => Promise<unknown>;
  let closed: number;
  beforeEach(() => {
    __forTest.reset();
    undo = [fakeToasts()];
    sent = [];
    closed = 0;
    answer = async () => ({ ok: true, waiting: 0, held: false, added: ["docs"], failed: [] });
    for (const name of ["addClaudeExtServer", "editClaudeExtServer", "addClaudeExtConnector", "openExternal"] as const) {
      const was = api[name];
      (api as Record<string, unknown>)[name] = (...args: unknown[]) => (sent.push([name, ...args]), answer());
      undo.push(() => void ((api as Record<string, unknown>)[name] = was));
    }
  });
  afterEach(async () => {
    await screen?.unmount();
    screen = null;
    for (const u of undo.reverse()) u();
    __forTest.reset();
  });
  const add = async (scopes: ExtConfigScope[] = ["user", "local", "project"]) =>
    (screen = await mount(<ServerForm scope={TASK} context={context({ scopes })} onClose={() => closed++} />));
  const id = "claude-ext-servers-add";

  test("an empty form names what is missing and sends nothing", async () => {
    const s = await add();
    await s.submit(`${id}-form`);
    expect(s.get(`${id}-name`).props["aria-invalid"]).toBe(true);
    expect(s.get(`${id}-command`).props["aria-invalid"]).toBe(true);
    expect(sent).toEqual([]);
    await s.type(`${id}-name`, "docs");
    expect(s.get(`${id}-name`).props["aria-invalid"]).toBeUndefined();
  });
  test("adds a program in the picked scope, then closes", async () => {
    const s = await add();
    await s.type(`${id}-name`, " docs ");
    await s.type(`${id}-command`, "npx");
    await s.type(`${id}-args`, "-y\ndocs");
    await s.press(`${id}-scope-local`);
    await s.submit(`${id}-form`);
    expect(sent).toEqual([["addClaudeExtServer", TASK, { name: "docs", definition: { type: "stdio", command: "npx", args: ["-y", "docs"] }, scope: "local" }]]);
    expect([closed, toasts[0]!.title]).toEqual([1, "“docs” is added"]);
  });
  test("a second submit while the first is under way sends nothing, and the button says so", async () => {
    let end!: (v: unknown) => void;
    answer = () => new Promise((ok) => (end = ok));
    const s = await add();
    await s.type(`${id}-name`, "docs");
    await s.type(`${id}-command`, "npx");
    await s.submit(`${id}-form`);
    expect(s.get(`${id}-submit`).props).toMatchObject({ "aria-disabled": true, "aria-busy": true });
    expect(s.get(`${id}-submit`).props.disabled).toBeFalsy();
    await s.submit(`${id}-form`);
    end({ ok: true, waiting: 0, held: false, added: ["docs"], failed: [] });
    await until("the form closed", () => closed === 1);
    // Changes go one after another: a second one would be sent only now.
    await Bun.sleep(5);
    expect(sent).toHaveLength(1);
  });
  test("a client secret travels beside the definition, never in it, and only for an address", async () => {
    const s = await add(["user"]);
    await s.type(`${id}-name`, "docs");
    await s.press(`${id}-type-http`);
    await s.type(`${id}-url`, "https://a.example/mcp");
    await s.press(`${id}-more`);
    await s.type(`${id}-client-id`, "abc");
    await s.type(`${id}-client-secret`, "hush");
    expect(s.get(`${id}-client-secret`).props.type).toBe("password");
    await s.submit(`${id}-form`);
    expect(sent[0]![2]).toEqual({ name: "docs", definition: { type: "http", url: "https://a.example/mcp", oauth: { clientId: "abc" } }, scope: "user", clientSecret: "hush" });
  });
  test("a callback port that is no number is refused at the field, not dropped", async () => {
    const s = await add(["user"]);
    await s.type(`${id}-name`, "docs");
    await s.press(`${id}-type-http`);
    await s.type(`${id}-url`, "https://a.example/mcp");
    await s.press(`${id}-more`);
    // A number input reports "80a0" as an empty value, which reads as "no port".
    expect(s.get(`${id}-callback-port`).props.type).not.toBe("number");
    await s.type(`${id}-callback-port`, "80a0");
    await s.press(`${id}-more`);
    await s.submit(`${id}-form`);
    expect(sent).toEqual([]);
    expect(s.get(`${id}-callback-port`).props).toMatchObject({ value: "80a0", "aria-invalid": true });
  });
  test("the core's refusal stays in the form with what was typed", async () => {
    const s = await add();
    await s.type(`${id}-name`, "docs");
    await s.type(`${id}-command`, "npx");
    answer = async () => { throw new ClaudeExtApiError("MCP server docs already exists in user config", 502, { error: "x", code: "ext-claude-failed" }); };
    await s.submit(`${id}-form`);
    expect(textOf(s.get(`${id}-error`))).toBe("The server was not addedMCP server docs already exists in user config");
    expect([closed, s.get(`${id}-command`).props.value, toasts]).toEqual([0, "npx", []]);
  });
  test("a form that is closed while it saves still says how it ended, and closes nothing else", async () => {
    const s = await add();
    await s.type(`${id}-name`, "docs");
    await s.type(`${id}-command`, "npx");
    let fail!: (e: Error) => void;
    answer = () => new Promise((_, reject) => (fail = reject));
    await s.submit(`${id}-form`);
    expect(s.get(`${id}-submit`).props["aria-disabled"]).toBe(true);
    await s.submit(`${id}-form`);
    expect(sent).toHaveLength(1);
    expect(textOf(s.get(`${id}-submit`))).toBe("Adding…");
    await s.unmount();
    screen = null;
    fail(new Error("disk full"));
    await until("the toast", () => toasts.length > 0);
    expect([toasts[0]!.title, toasts[0]!.text, closed]).toEqual(["The server was not added", "disk full", 0]);
  });
  test("a change whose answer was lost names what it was about, in the form and once it was closed", async () => {
    const lost = async (): Promise<never> => {
      throw new ApiTransitError("request to http://127.0.0.1:1/x failed");
    };
    answer = lost;
    const s = await add();
    await s.type(`${id}-name`, "docs");
    await s.type(`${id}-command`, "npx");
    await s.submit(`${id}-form`);
    expect(textOf(s.get(`${id}-error`))).toStartWith("The server “docs” may or may not have been added.");
    // Typed after the failure: the heading stays about the server that was sent.
    await s.type(`${id}-name`, "other");
    expect(textOf(s.get(`${id}-error`))).toStartWith("The server “docs” may or may not have been added.");
    await s.unmount();
    screen = null;

    const e = "claude-ext-servers-edit";
    const edit = { name: "docs", scope: "user" as const, scopeLabel: "All my projects", config: { command: "npx" } };
    let fail!: (e: Error) => void;
    answer = () => new Promise((_ok, no) => (fail = no));
    const edited = await mount(<ServerForm scope={TASK} context={context()} edit={edit} onClose={() => closed++} />);
    await edited.submit(`${e}-form`);
    await edited.unmount();
    fail(new ApiTransitError("x"));
    await until("the toast", () => toasts.length === 1);
    expect(toasts[0]).toMatchObject({ kind: "error", title: "“docs” may or may not have been saved.", stays: true });

    answer = lost;
    const c = "claude-ext-servers-connector";
    const connector = (screen = await mount(<ConnectorForm scope={TASK} context={context()} onClose={() => closed++} />));
    await connector.type(`${c}-name`, "docs");
    await connector.type(`${c}-url`, "https://a.example/mcp");
    await connector.submit(`${c}-form`);
    expect(textOf(connector.get(`${c}-error`))).toStartWith("The connector “docs” may or may not have been added.");
  });
  test("what others named is written out where it would hide or reorder the text", async () => {
    const odd = "\u202e";
    const edit = { name: `do${odd}cs`, scope: "local" as const, scopeLabel: `/repo${odd}`, config: { command: "npx" } };
    const s = (screen = await mount(<ServerForm scope={TASK} context={context()} edit={edit} onClose={() => closed++} />));
    expect(s.text()).toContain("Stored in “/repo\\u202e”");
    expect(s.get("claude-ext-servers-edit-form").props["aria-label"]).toBe("Edit do\\u202ecs");
    answer = async () => ({ ok: true, waiting: 0, held: false });
    await s.submit("claude-ext-servers-edit-form");
    await until("the toast", () => toasts.length === 1);
    expect(toasts[0]!.title).toBe("“do\\u202ecs” is saved");
    await s.unmount();
    const c = (screen = await mount(<ConnectorForm scope={TASK} context={context({ harnessLabel: `Wo${odd}rk`, email: `dev${odd}@example.com` })} onClose={() => closed++} />));
    expect(c.text()).toContain("the claude.ai account of Wo\\u202erk (dev\\u202e@example.com), not on");
  });
  test("a change the stack's other accounts did not all get is a warning that stays, also with no note", () => {
    reportChange("“docs” is added", { waiting: 0, held: false, mirrored: false });
    reportChange("“docs” is removed", { waiting: 0, held: false, mirrored: true });
    expect(toasts).toEqual([
      { kind: "warning", title: "“docs” is added", text: "It was not copied to every account of the stack.", stays: true },
      { kind: "success", title: "“docs” is removed", text: "", stays: false },
    ]);
  });
  test("an edit begins from the shown definition, keeps its scope, and a poll does not replace what is typed", async () => {
    const edit = { name: "docs", scope: "local" as const, scopeLabel: "Only me, this repository", config: { command: "npx", env: { API_KEY: "•••" } } };
    const form = (config: Record<string, unknown>) => <ServerForm scope={TASK} context={context()} edit={{ ...edit, config }} onClose={() => closed++} />;
    const s = (screen = await mount(form(edit.config)));
    const e = "claude-ext-servers-edit";
    expect(s.get(`${e}-env`).props.value).toBe("API_KEY=•••");
    expect(s.has(`${e}-name`)).toBe(false);
    await s.type(`${e}-command`, "bunx");
    await s.render(form({ command: "other" }));
    expect(s.get(`${e}-command`).props.value).toBe("bunx");
    // Another program would get the stored key: said first, and sent on the second press.
    await s.submit(`${e}-form`);
    expect(sent).toEqual([]);
    expect(textOf(s.get(`${e}-moved`))).toStartWith("The stored API_KEY variable will be passed to the program “bunx”.");
    expect(textOf(s.get(`${e}-submit`))).toBe("Save anyway");
    await s.submit(`${e}-form`);
    expect(sent).toEqual([["editClaudeExtServer", TASK, "docs", { definition: { type: "stdio", command: "bunx", env: { API_KEY: "•••" } }, scope: "local" }]]);
  });
  test("a kept secret that would go to another address is named before it is sent, until the definition changes again", async () => {
    const config = { type: "http", url: "https://a.example/mcp", headers: { Authorization: "•••", "X-Team": "a" } };
    const s = (screen = await mount(<ServerForm scope={TASK} context={context()} edit={{ name: "docs", scope: "user", scopeLabel: "All my projects", config }} onClose={() => closed++} />));
    const e = "claude-ext-servers-edit";
    // The same address: nothing moves, so nothing is asked.
    await s.type(`${e}-headers`, "Authorization: •••\nX-Team: b");
    await s.submit(`${e}-form`);
    expect(sent).toHaveLength(1);
    expect(s.has(`${e}-moved`)).toBe(false);
    await s.type(`${e}-url`, "https://other.example/mcp");
    await s.submit(`${e}-form`);
    expect(sent).toHaveLength(1);
    expect(textOf(s.get(`${e}-moved`))).toBe(
      "The stored Authorization header will be sent to other.example.Replace or delete it if it should not go there, or save again to send it.",
    );
    // What is sent the second time is not what was named: it is named again.
    await s.type(`${e}-url`, "https://third.example/mcp");
    expect(s.has(`${e}-moved`)).toBe(false);
    await s.submit(`${e}-form`);
    expect([sent.length, textOf(s.get(`${e}-moved`))]).toEqual([1, expect.stringContaining("will be sent to third.example.")]);
    await s.submit(`${e}-form`);
    expect(sent[1]).toEqual(["editClaudeExtServer", TASK, "docs", { definition: { type: "http", url: "https://third.example/mcp", headers: { Authorization: "•••", "X-Team": "b" } }, scope: "user" }]);
  });
  test("a backup account's own entry is edited as its own", async () => {
    const edit = { name: "docs", scope: "user" as const, scopeLabel: "All my projects", config: { command: "node" }, own: true as const };
    const s = (screen = await mount(<ServerForm scope={TASK} context={context()} edit={edit} onClose={() => closed++} />));
    expect(s.text()).toContain("on this account only");
    await s.submit("claude-ext-servers-edit-form");
    expect(sent[0]![3]).toEqual({ definition: { type: "stdio", command: "node" }, scope: "user", own: true });
  });
  test("a page to add a connector by hand names its host, and one that is no web page is not opened", async () => {
    const s = (screen = await mount(<ConnectorForm scope={TASK} context={context()} onClose={() => closed++} />));
    const c = "claude-ext-servers-connector";
    await s.type(`${c}-name`, "docs");
    await s.type(`${c}-url`, "https://a.example/mcp");
    answer = async () => { throw new ClaudeExtApiError("Not allowed here", 502, { error: "x", code: "ext-claude-failed", link: "https://claude.ai/settings/connectors" }); };
    await s.submit(`${c}-form`);
    expect(textOf(s.get("claude-ext-servers-open-link-host"))).toBe("Opens claude.ai");
    answer = async () => { throw new ClaudeExtApiError("Not allowed here", 502, { error: "x", code: "ext-claude-failed", link: "javascript:alert(1)" }); };
    await s.submit(`${c}-form`);
    await until("the new refusal", () => s.has("claude-ext-servers-open-link-refused"));
    expect(s.has("claude-ext-servers-open-link")).toBe(false);
    expect(textOf(s.get("claude-ext-servers-open-link-refused"))).toBe("Only a web address (http or https) is opened from here.");
  });
  test("a kept headersHelper, which has no field, is shown with what it does", async () => {
    const edit = { name: "docs", scope: "user" as const, scopeLabel: "All my projects", config: { type: "http", url: "https://a.example", headersHelper: "./token.sh" } };
    const s = (screen = await mount(<ServerForm scope={TASK} context={context()} edit={edit} onClose={() => closed++} />));
    const runs = "claude-ext-servers-edit-runs";
    expect(textOf(s.get(runs))).toContain("runs the program in “headersHelper” on this computer");
    expect(textOf(s.get(runs))).toContain("./token.sh");
    // A program takes nothing of the address along.
    await s.press("claude-ext-servers-edit-type-stdio");
    expect(s.has(runs)).toBe(false);
  });
  test("a definition the fields cannot show is edited as JSON", async () => {
    const s = (screen = await mount(
      <ServerForm scope={TASK} context={context()} edit={{ name: "docs", scope: "user", scopeLabel: "All my projects", config: { command: "sh", args: ["-c", "a\nb"] } }} onClose={() => closed++} />,
    ));
    const e = "claude-ext-servers-edit";
    expect(s.has(`${e}-command`)).toBe(false);
    await s.type(`${e}-json`, "{");
    await s.submit(`${e}-form`);
    expect([sent.length, s.get(`${e}-json`).props["aria-invalid"]]).toEqual([0, true]);
    await s.type(`${e}-json`, '{"command": "sh", "args": ["-c", "a\\nc"]}');
    await s.submit(`${e}-form`);
    expect(sent[0]![3]).toEqual({ definition: { command: "sh", args: ["-c", "a\nc"] }, scope: "user" });
  });
  test("a connector that Claude could not add offers the page to add it by hand", async () => {
    const s = (screen = await mount(<ConnectorForm scope={TASK} context={context()} onClose={() => closed++} />));
    const c = "claude-ext-servers-connector";
    expect(s.text()).toContain("dev@example.com");
    await s.type(`${c}-name`, "docs");
    await s.type(`${c}-url`, "ftp://x");
    await s.submit(`${c}-form`);
    expect(sent).toEqual([]);
    await s.type(`${c}-url`, "https://a.example/mcp");
    answer = async () => { throw new ClaudeExtApiError("Not allowed here", 502, { error: "x", code: "ext-claude-failed", link: "https://claude.ai/settings/connectors" }); };
    await s.submit(`${c}-form`);
    answer = async () => ({ opened: false });
    await s.press("claude-ext-servers-open-link", s.get(`${c}-error`));
    expect(sent[1]).toEqual(["openExternal", "https://claude.ai/settings/connectors"]);
    expect(toasts[0]).toMatchObject({ title: "The browser did not open", text: "https://claude.ai/settings/connectors" });
  });
});
