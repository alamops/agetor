import { expect, test } from "bun:test";
import { type Connection, serviceOf, SERVICES } from "../../shared/connections.ts";
import { connectionForm, connectionInput, connectionSays, levelsSay, stays, withLevel } from "./connection-form";

const saved = (more: Partial<Connection>): Connection => ({
  id: "1", name: "Wiki", service: null, url: "https://a.example/mcp", command: null, auth: "none", clientId: null, scopes: null, secrets: [], clientSecret: false, state: "ready", problem: null, tools: [],
  checkedAt: 1, createdAt: 1, ...more,
});

test("a service is ready to connect as it opens, unless it needs a key or an app", () => {
  for (const s of SERVICES) {
    const got = connectionInput(connectionForm(s, []), s);
    if (s.ownApp) expect(got).toEqual({ error: "The Client ID of your app is missing." });
    else expect(got).toMatchObject({ value: { name: s.name, service: s.id, url: s.url, auth: s.auths[0] } });
  }
  const slack = serviceOf("slack")!;
  expect(connectionInput({ ...connectionForm(slack, []), clientId: " 1.2 " }, slack)).toMatchObject({ value: { clientId: "1.2", scopes: slack.ownApp!.scopes } });
  expect(connectionForm(slack, ["slack", "Slack 2"]).name).toBe("Slack 3");
});

test("a key goes into its header, and a saved one stays when nothing is typed", () => {
  const jira = serviceOf("atlassian")!;
  const form = { ...connectionForm(jira, []), auth: "key" as const };
  expect(connectionInput(form, jira)).toEqual({ error: "API token is missing." });
  expect(connectionInput({ ...form, key: "abc" }, jira)).toEqual({ error: "Email is missing." });
  expect(connectionInput({ ...form, key: "abc", account: "a@b.example" }, jira)).toMatchObject({ value: { secrets: { Authorization: `Basic ${btoa("a@b.example:abc")}` } } });
  const from = saved({ service: "atlassian", url: jira.url, auth: "key", secrets: ["Authorization"] });
  const got = connectionInput(connectionForm(jira, [], from), jira, from);
  expect(got).toMatchObject({ value: { auth: "key" } });
  expect((got as { value: object }).value).not.toHaveProperty("secrets");
});

test("a saved secret stays only for the server and the app it was given for", () => {
  const wiki = saved({ auth: "key", secrets: ["X-Key"] });
  const form = connectionForm(null, [], wiki);
  expect(stays(form, wiki)).toEqual({ server: true, secrets: true, clientSecret: false });
  expect(stays({ ...form, url: "https://a.example/other" }, wiki).secrets).toBe(true);
  const moved = { ...form, url: "https://b.example/mcp" };
  expect(stays(moved, wiki)).toEqual({ server: false, secrets: false, clientSecret: false });
  expect(connectionInput(moved, null, wiki)).toEqual({ error: "Give at least one header." });
  expect(stays({ ...form, url: "no address" }, wiki).server).toBe(false);

  const program = saved({ url: null, command: ["npx", "a"], secrets: ["API_KEY"] });
  const line = connectionForm(null, [], program);
  expect(stays(line, program).secrets).toBe(true);
  expect(stays({ ...line, command: "npx a --more" }, program)).toMatchObject({ server: false, secrets: false });

  const app = saved({ auth: "oauth", clientId: "1", clientSecret: true });
  const own = connectionForm(null, [], app);
  expect(stays(own, app).clientSecret).toBe(true);
  expect(stays({ ...own, clientId: "2" }, app)).toMatchObject({ server: true, clientSecret: false });

  const jira = serviceOf("atlassian")!;
  const from = saved({ service: "atlassian", url: jira.url, auth: "key", secrets: ["Authorization"] });
  expect(connectionInput({ ...connectionForm(jira, [], from), account: "b@b.example" }, jira, from)).toEqual({ error: "Type the API token too: the two are saved as one." });
});

test("no tool stays above a group that is lowered", () => {
  const tools = [{ name: "look", description: "", reads: true }, { name: "send", description: "", reads: false }, { name: "drop", description: "", reads: false }];
  const at = { connectionId: "1", read: "allowed", change: "ask", tools: { look: "allowed", send: "allowed", drop: "off", gone: "allowed" }, trusted: false } as const;
  expect(withLevel(at, "change", "off", tools)).toEqual({ ...at, change: "off", tools: { look: "allowed", drop: "off" } });
  expect(withLevel(at, "change", "allowed", tools)).toEqual({ ...at, change: "allowed" });
});

test("headers and variables have one on each line", () => {
  const form = { ...connectionForm(null, []), name: "Mine", url: "https://a.example", auth: "key" as const };
  expect(connectionInput(form, null)).toEqual({ error: "Give at least one header." });
  expect(connectionInput({ ...form, headers: "X-A: 1:2\r\n\n X-B:3" }, null)).toMatchObject({ value: { secrets: { "X-A": "1:2", "X-B": "3" } } });
  expect(connectionInput({ ...form, headers: "X-A: 1\nnothing" }, null)).toEqual({ error: 'Line 2 has no ":" after a name.' });
  const program = { ...form, kind: "program" as const, command: `npx -y "some server"`, variables: "error=x=y" };
  expect(connectionInput(program, null)).toEqual({ value: { name: "Mine", service: null, url: null, command: ["npx", "-y", "some server"], auth: "none", secrets: { error: "x=y" } } });
  expect(connectionInput({ ...program, command: " " }, null)).toEqual({ error: "Say which program to start." });
});

test("a command reads back as it was", () => {
  const command = ["/opt/my tool/bin", "--say", "it's", "$HOME", ""];
  const from = saved({ url: null, command });
  expect(connectionInput(connectionForm(null, [], from), null, from)).toMatchObject({ value: { command } });
});

test("how it is doing, in words", () => {
  expect(connectionSays(saved({ tools: [{ name: "a", description: "", reads: true }] }))).toEqual({ text: "1 tool", tone: "ready" });
  expect(connectionSays(saved({ state: "sign-in" })).tone).toBe("waits");
  expect(levelsSay({ connectionId: "1", read: "allowed", change: "ask", tools: { a: "off" }, trusted: false })).toBe("Reading: allowed, changing: ask me, 1 tool set apart");
});
