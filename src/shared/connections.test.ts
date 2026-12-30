import { expect, test } from "bun:test";
import {
  allowsMoreConnections, connectionLevelOf, connectionProblem, connectionUrlProblem, type CrewConnection, keyHeader, parseConnectionInput, parseCrewConnection, readCrewConnection,
  serviceOf, SERVICES, SIGN_IN_REDIRECT,
} from "./connections.ts";

const at = (more: Partial<CrewConnection> = {}): CrewConnection => ({ connectionId: "a", read: "allowed", change: "ask", tools: {}, trusted: false, ...more });

test("a tool has its own level, or the one of its kind", () => {
  const tools = { send: "off", constructor: "allowed" } as const;
  expect(connectionLevelOf(at({ tools }), { name: "send", reads: false })).toBe("off");
  expect(connectionLevelOf(at({ tools }), { name: "constructor", reads: false })).toBe("allowed");
  expect(connectionLevelOf(at(), { name: "toString", reads: false })).toBe("ask");
  expect(connectionLevelOf(at(), { name: "search", reads: true })).toBe("allowed");
});

test("more is a new connection, a higher level, or a tool that loses its own", () => {
  expect(allowsMoreConnections([], [at()])).toBe(false);
  expect(allowsMoreConnections([at({ change: "off", read: "ask" })], [at()])).toBe(false);
  expect(allowsMoreConnections([at({ tools: { send: "off" } })], [at()])).toBe(false);
  expect(allowsMoreConnections([at()], [at({ trusted: true })])).toBe(false);
  expect(allowsMoreConnections([at({ trusted: true })], [at()])).toBe(true);
  expect(allowsMoreConnections([at()], [])).toBe(true);
  expect(allowsMoreConnections([at({ change: "allowed" })], [at()])).toBe(true);
  expect(allowsMoreConnections([at({ tools: { send: "allowed" } })], [at()])).toBe(true);
  expect(allowsMoreConnections([at()], [at({ tools: { send: "off" } })])).toBe(true);
});

test("an entry of a project is checked, and what is saved is read with care", () => {
  expect(parseCrewConnection({ connectionId: "a" })).toEqual({ value: at() });
  for (const bad of [null, {}, { connectionId: "a", read: "yes" }, { connectionId: "a", tools: { x: 1 } }, { connectionId: "a", trusted: "yes" }, { connectionId: "a", tools: [] }]) expect(parseCrewConnection(bad)).toHaveProperty("error");
  expect(readCrewConnection({ connectionId: "a", read: "allowed", change: "later", tools: '{"x":"new","y":"ask"}', trusted: 0 })).toEqual(at({ change: "off", tools: { x: "off", y: "ask" } }));
});

test("an address is encrypted or on this computer, and holds no password", () => {
  for (const ok of ["https://a.example/mcp", "http://localhost:3845/mcp", "http://127.0.0.1:1/x", "http://[::1]:2/"]) expect(connectionUrlProblem(ok)).toBeNull();
  for (const bad of ["http://a.example", "http://localhost.a.example", "file:///etc/passwd", "a.example", "https://u:p@a.example"]) expect(connectionUrlProblem(bad)).toBeString();
});

test("what the user gives is checked in parts and as a whole", () => {
  expect(parseConnectionInput({ name: " Wiki ", url: "https://a.example", auth: "none", other: 1 })).toEqual({ value: { name: "Wiki", url: "https://a.example", auth: "none" } });
  for (const bad of [[], { name: "" }, { name: "a\nb" }, { auth: "saml" }, { command: [] }, { command: ["", "x"] }, { secrets: { A: 1 } }, { clientId: 3 }]) expect(parseConnectionInput(bad)).toHaveProperty("error");
  const url = "https://a.example";
  expect(connectionProblem({ name: "a", auth: "none" })).toContain("one of the two");
  expect(connectionProblem({ name: "a", auth: "none", url, command: ["x"] })).toContain("one of the two");
  expect(connectionProblem({ name: "a", auth: "oauth", command: ["x"] })).toContain("by itself");
  expect(connectionProblem({ name: "a", auth: "key", url })).toBe("the key is missing");
  expect(connectionProblem({ name: "a", auth: "key", url, secrets: { Host: "x" } })).toContain("can't be a header");
  expect(connectionProblem({ name: "a", auth: "key", url, secrets: { "X-Key": "a\r\nHost: b" } })).toContain("can't carry");
  expect(connectionProblem({ name: "a", auth: "none", command: ["x"], secrets: { "A-B": "x" } })).toContain("name of a variable");
  expect(connectionProblem({ name: "a", auth: "none", command: ["x"], secrets: { A_B: "x" } })).toBeNull();
});

test("a key is sent the way its service wants it", () => {
  expect(keyHeader("bearer", " Bearer abc ")).toEqual({ Authorization: "Bearer abc" });
  expect(keyHeader("basic", "tokén", "ana@a.example")).toEqual({ Authorization: `Basic ${Buffer.from("ana@a.example:tokén").toString("base64")}` });
});

test("every service can be connected as it is offered", () => {
  expect(new Set(SERVICES.map((s) => s.id)).size).toBe(SERVICES.length);
  for (const s of SERVICES) {
    expect(connectionUrlProblem(s.url)).toBeNull();
    expect(s.auths.includes("key")).toBe(s.key !== undefined);
  }
  const app = new URL(serviceOf("slack")!.ownApp!.createUrl);
  const manifest = JSON.parse(app.searchParams.get("manifest_json")!);
  expect(manifest.oauth_config).toMatchObject({ redirect_urls: [SIGN_IN_REDIRECT], pkce_enabled: true });
  expect(manifest.oauth_config.scopes.user.join(" ")).toBe(serviceOf("slack")!.ownApp!.scopes);
});
