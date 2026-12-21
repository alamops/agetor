import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { api } from "../../lib/api.ts";
import { __forTest } from "../../lib/claude-ext-store.ts";
import { ApiTransitError } from "../../lib/net-retry.ts";
import type { ExtConfigScope } from "../../../shared/claude-ext.ts";
import { ServerPasteForm, pastedSubject, readPasted } from "./ServerPasteForm.tsx";
import { context, fakeToasts, mount, textOf, toasts, type Screen } from "./servers-test-host.ts";

const PROGRAM = "It is a program that runs on this computer with your permissions.";

describe("readPasted", () => {
  test("tells JSON, a command line and a connector apart", () => {
    expect(readPasted("  \n ")).toEqual({ kind: "empty" });
    expect(readPasted('{"mcpServers": {"a": {"command": "npx"}, "b": {"url": "https://b.example/mcp"}}}')).toEqual({
      kind: "servers", source: "json", servers: [{ name: "a", target: "npx", note: PROGRAM }, { name: "b", target: "https://b.example/mcp", note: "Claude connects to this address." }], clientSecret: null,
    });
    expect(readPasted('{"command": "npx"}')).toMatchObject({ servers: [{ name: null, target: "npx" }] });
    expect(readPasted("claude mcp add docs -s project -- npx -y docs")).toMatchObject({ kind: "servers", source: "line", scope: "project", servers: [{ name: "docs", target: "npx" }] });
    expect(readPasted("claude mcp add --web docs https://a.example")).toEqual({ kind: "connector", name: "docs", url: "https://a.example" });
    expect(readPasted("npm install")).toMatchObject({ kind: "error" });
    expect(readPasted("[1]")).toMatchObject({ kind: "error" });
  });
  test("JSON copied out of the middle of a file, and VS Code's", () => {
    const want = { kind: "servers", source: "json", servers: [{ name: "a", target: "npx" }] };
    expect(readPasted('"mcpServers": {"a": {"command": "npx"}},')).toMatchObject(want);
    expect(readPasted('{"servers": {"a": {"command": "npx"}}, "inputs": []}')).toMatchObject(want);
    const commented = readPasted('// The team\'s servers\n{"mcpServers": {"a": {"command": "npx"}}}');
    expect(commented.kind === "error" && commented.error).toContain("JSON cannot have comments");
  });
  test("a secret in the pasted text is not in what is shown", () => {
    const shown = JSON.stringify([
      readPasted('{"a": {"url": "https://user:pw1@a.example/mcp?api_key=pw2", "headers": {"Authorization": "pw3"}}}'),
      readPasted("claude mcp add a -e KEY=pw4 -- npx --token pw5"),
    ]);
    for (const secret of ["pw1", "pw2", "pw3", "pw4", "pw5"]) expect(shown).not.toContain(secret);
  });
  test("asks for a client secret when the line has the flag, and offers it when there is a client ID", () => {
    const line = "claude mcp add docs https://a.example --transport http --client-id abc";
    expect(readPasted(`${line} --client-secret`)).toMatchObject({ clientSecret: "required" });
    expect(readPasted(line)).toMatchObject({ clientSecret: "optional" });
    expect(readPasted('{"url": "https://a.example", "oauth": {"clientId": "abc"}}')).toMatchObject({ clientSecret: "optional" });
  });
});

describe("the form", () => {
  const TASK = { task: "t1" };
  const id = "claude-ext-servers-paste";
  let screen: Screen | null = null;
  let undo: (() => void)[];
  let sent: unknown[][];
  let answer: object;
  let closed: number;
  beforeEach(() => {
    __forTest.reset();
    const was = api.addClaudeExtServer;
    undo = [fakeToasts(), () => void (api.addClaudeExtServer = was)];
    sent = [];
    closed = 0;
    answer = { ok: true, waiting: 0, held: false, added: ["docs"], failed: [] };
    api.addClaudeExtServer = (async (...args: unknown[]) => (sent.push(args), answer)) as never;
  });
  afterEach(async () => {
    await screen?.unmount();
    for (const u of undo) u();
    __forTest.reset();
  });
  const open = async (scopes: ExtConfigScope[] = ["user", "local", "project"]) =>
    (screen = await mount(<ServerPasteForm scope={TASK} context={context({ scopes })} onClose={() => closed++} />));

  test("the preview writes out what would hide or reorder the address, and shows a connector's", async () => {
    const s = await open();
    await s.type(`${id}-text`, '{"docs": {"url": "https://a.example/\u202egro.live"}}');
    expect(textOf(s.get(`${id}-preview`))).toContain("https://a.example/\\u202egro.live");
    await s.type(`${id}-text`, "claude mcp add --web docs https://b.example/mcp?key=pw1");
    expect(textOf(s.get(`${id}-preview`))).toContain("https://b.example/mcp");
    expect(textOf(s.get(`${id}-preview`))).not.toContain("pw1");
  });
  test("an add whose answer was lost names the servers it was for (R2-S16)", async () => {
    api.addClaudeExtServer = (async () => {
      throw new ApiTransitError("request to http://127.0.0.1:1/x failed");
    }) as never;
    const s = await open();
    await s.type(`${id}-text`, '{"docs": {"command": "npx"}}');
    await s.submit(`${id}-form`);
    expect(textOf(s.get(`${id}-error`))).toStartWith("The server “docs” may or may not have been added.");
  });
  test("a pasted connector, and a server whose name is typed, are named too; what has no name is not", async () => {
    api.addClaudeExtServer = (async () => {
      throw new ApiTransitError("request to http://127.0.0.1:1/x failed");
    }) as never;
    const s = await open();
    await s.type(`${id}-text`, "claude mcp add --web docs https://a.example");
    await s.submit(`${id}-form`);
    expect(textOf(s.get(`${id}-error`))).toStartWith("The connector “docs” may or may not have been added.");
    await s.type(`${id}-text`, '{"command": "npx"}');
    await s.type(`${id}-name`, "notes");
    await s.submit(`${id}-form`);
    expect(textOf(s.get(`${id}-error`))).toStartWith("The server “notes” may or may not have been added.");
    expect(pastedSubject(readPasted('{"command": "npx"}'), "")).toEqual({ what: "The pasted server", done: "added" });
    expect(pastedSubject(readPasted('{"a": {"command": "x"}, "b": {"command": "y"}}'), "")).toEqual({ what: "The servers “a”, “b”", done: "added" });
  });
  test("the preview says what each one runs", async () => {
    const s = await open();
    await s.type(`${id}-text`, '{"a": {"command": "npx"}, "b": {"type": "http", "url": "https://b.example", "headersHelper": "./x.sh"}}');
    expect(textOf(s.get(`${id}-preview`))).toContain(PROGRAM);
    expect(textOf(s.get(`${id}-preview`))).toContain("runs the program in “headersHelper” on this computer");
  });
  test("a line is sent as it was pasted, in the scope it names until another is picked", async () => {
    const line = "claude mcp add docs -s project -- npx docs";
    const s = await open();
    await s.type(`${id}-text`, line);
    expect(textOf(s.get(`${id}-preview`))).toContain("docs npx");
    expect(s.get(`${id}-scope-project`).props["aria-checked"]).toBe(true);
    await s.submit(`${id}-form`);
    await s.press(`${id}-scope-user`);
    await s.submit(`${id}-form`);
    expect(sent).toEqual([[TASK, { line, scope: "project" }], [TASK, { line, scope: "user" }]]);
    expect(closed).toBe(2);
  });
  test("a scope that is not possible here is said, and not used", async () => {
    const s = await open(["user"]);
    await s.type(`${id}-text`, "claude mcp add docs -s project -- npx docs");
    expect(s.text()).toContain("The line asks for the scope “project”, which is not possible from here.");
    await s.submit(`${id}-form`);
    expect(sent[0]![1]).toMatchObject({ scope: "user" });
  });
  test("JSON without a name asks for one, and nothing is sent before it has it", async () => {
    const s = await open();
    await s.type(`${id}-text`, '{"command": "npx"}');
    await s.submit(`${id}-form`);
    expect([sent.length, s.get(`${id}-name`).props["aria-invalid"]]).toEqual([0, true]);
    await s.type(`${id}-name`, "docs");
    await s.submit(`${id}-form`);
    expect(sent).toEqual([[TASK, { json: '{"command": "npx"}', name: "docs", scope: "user" }]]);
  });
  test("--client-secret must be typed, and a connector has no scope", async () => {
    const line = "claude mcp add docs https://a.example --transport http --client-secret";
    const s = await open();
    await s.type(`${id}-text`, line);
    await s.submit(`${id}-form`);
    expect(sent).toEqual([]);
    await s.type(`${id}-client-secret`, "hush");
    await s.submit(`${id}-form`);
    const web = "claude mcp add --web docs https://a.example";
    await s.type(`${id}-text`, web);
    expect(s.has(`${id}-scope`)).toBe(false);
    await s.submit(`${id}-form`);
    expect(sent).toEqual([[TASK, { line, scope: "user", clientSecret: "hush" }], [TASK, { line: web }]]);
  });
  test("a typed secret does not go to another server that is pasted after it", async () => {
    const line = (url: string) => `claude mcp add docs ${url} --transport http --client-id abc`;
    const s = await open();
    await s.type(`${id}-text`, line("https://a.example"));
    await s.type(`${id}-client-secret`, "hush");
    await s.type(`${id}-text`, `${line("https://a.example")} `);
    expect(s.get(`${id}-client-secret`).props.value).toBe("hush");
    await s.type(`${id}-text`, line("https://b.example"));
    expect(s.get(`${id}-client-secret`).props.value).toBe("");
    await s.submit(`${id}-form`);
    expect(sent).toEqual([[TASK, { line: line("https://b.example"), scope: "user" }]]);
  });
  test("nor to the same server when its client ID, or a masked part of its address, is another one", async () => {
    const line = (url: string, client: string) => `claude mcp add docs ${url} --transport http --client-id ${client}`;
    const s = await open();
    const typed = async (from: string, to: string) => {
      await s.type(`${id}-text`, from);
      await s.type(`${id}-client-secret`, "hush");
      await s.type(`${id}-text`, to);
      return s.get(`${id}-client-secret`).props.value;
    };
    expect(await typed(line("https://a.example", "abc"), line("https://a.example", "xyz"))).toBe("");
    expect(await typed(line("https://a.example/mcp?team=one", "abc"), line("https://a.example/mcp?team=two", "abc"))).toBe("");
    // The same definition, written another way.
    const json = (space: number) => JSON.stringify({ docs: { url: "https://a.example", oauth: { clientId: "abc" } } }, null, space);
    expect(await typed(json(0), json(2))).toBe("hush");
  });
  test("text that is not understood shows why and sends nothing; so does an empty box", async () => {
    const s = await open();
    await s.submit(`${id}-form`);
    expect(s.text()).toContain("Paste something first.");
    await s.type(`${id}-text`, "{oops");
    await s.submit(`${id}-form`);
    expect(s.text()).toContain("This is not valid JSON");
    expect(sent).toEqual([]);
  });
  test("when only some were added, the form stays and names the others", async () => {
    const s = await open();
    await s.type(`${id}-text`, '{"a": {"command": "x"}, "b": {"command": "y"}}');
    expect(textOf(s.get(`${id}-preview`))).toContain("This adds 2 servers:");
    answer = { ok: true, waiting: 0, held: false, added: ["a"], failed: [{ name: "b", error: "already exists" }] };
    await s.submit(`${id}-form`);
    expect(textOf(s.get(`${id}-partly`))).toBe("Added: a. These were not:b: already exists");
    // Not a green "is added": it is told as what it is.
    expect([closed, toasts.length]).toEqual([0, 1]);
    expect(toasts[0]).toMatchObject({ kind: "warning", title: "“a” added, others were not", stays: true });
  });
  test("what the core and the pasted text name is written out where it would hide or reorder the text", async () => {
    const s = await open();
    await s.type(`${id}-text`, '{"a": {"command": "x"}, "b": {"command": "y"}}');
    answer = { ok: true, waiting: 0, held: false, added: ["a\u202e"], failed: [{ name: "b\u202e", error: "no\u202e" }] };
    await s.submit(`${id}-form`);
    expect(textOf(s.get(`${id}-partly`))).toBe("Added: a\\u202e. These were not:b\\u202e: no\\u202e");
    expect(toasts[0]!.title).toBe("“a\\u202e” added, others were not");
    await s.type(`${id}-text`, '{"a\u202eb": {"command": "x"}}');
    expect(s.text()).toContain("a\\u202eb");
    expect(s.text()).not.toContain("\u202e");
  });
});
