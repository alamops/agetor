import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  CLAUDE_EXT_OPS,
  EXT_ERROR_CODES,
  EXT_MASK,
  HOOK_EVENTS,
  HOOK_EVENT_CATALOG,
  MANAGER_SLASH_COMMANDS,
  MaskedValueError,
  canonicalMcpDefinition,
  extErrorStatus,
  isExtPending,
  mcpSecretValues,
  mergeMaskedDefinition,
  mergeMaskedHook,
  normalizeMcpUrl,
  redactHookConfig,
  mcpDefinitionNote,
  redactMcpConfig,
  redactMcpStatus,
  redactUrl,
  scrubSecrets,
  type AuthStartResult,
  type CapabilitiesResult,
  type ClaudeExtOp,
  type ClaudeExtOpMap,
  type ExtErrorBody,
  type McpServerDefinition,
  type ParkedAsk,
  type PluginScopeRequest,
} from "./claude-ext.ts";
import { managerSlashTarget, parseClaudeMcpAddLine } from "./claude-ext-parse.ts";

const M = EXT_MASK;

describe("redactMcpConfig", () => {
  const SECRET = "s3cr3t-value-1";
  const ROWS: { name: string; config: Record<string, unknown>; want: Record<string, unknown> }[] = [
    {
      name: "header values",
      config: { type: "http", url: "https://h.example/mcp", headers: { Authorization: `Bearer ${SECRET}`, "X-Plain": SECRET } },
      want: { type: "http", url: "https://h.example/mcp", headers: { Authorization: M, "X-Plain": M } },
    },
    {
      name: "environment values, whatever the name",
      config: { command: "run", env: { PLAIN: SECRET, api_key: SECRET } },
      want: { command: "run", env: { PLAIN: M, api_key: M } },
    },
    {
      name: "user-info and query values of the address",
      config: { type: "sse", url: `https://u:${SECRET}@h/x?k=${SECRET}` },
      want: { type: "sse", url: `https://h/x?k=${M}` },
    },
    {
      name: "an address's bare query and its fragment",
      config: { type: "http", url: `https://h/x?${SECRET}&b=${SECRET}#${SECRET}` },
      want: { type: "http", url: `https://h/x?${M}&b=${M}#${M}` },
    },
    { name: "--flag=value", config: { command: "r", args: [`--api-key=${SECRET}`, "x"] }, want: { command: "r", args: [`--api-key=${M}`, "x"] } },
    { name: "--flag value", config: { command: "r", args: ["--token", SECRET, "x"] }, want: { command: "r", args: ["--token", M, "x"] } },
    { name: "a value that starts with one hyphen", config: { command: "r", args: ["--token", `-${SECRET}`] }, want: { command: "r", args: ["--token", M] } },
    { name: "the next long flag is no value", config: { command: "r", args: ["--no-password", "--port", "1"] }, want: { command: "r", args: ["--no-password", "--port", "1"] } },
    {
      name: "a header given to the program",
      config: { command: "npx", args: ["bridge", "https://h/mcp", "--header", `Authorization: Bearer ${SECRET}`, "-H", `X-A:${SECRET}`] },
      want: { command: "npx", args: ["bridge", "https://h/mcp", "--header", `Authorization: ${M}`, "-H", `X-A: ${M}`] },
    },
    {
      name: "an environment value given to the program",
      config: { command: "docker", args: ["run", "-e", `PLAIN=${SECRET}`, "-e", "NAME_ONLY", `--env=OTHER=${SECRET}`, "image"] },
      want: { command: "docker", args: ["run", "-e", `PLAIN=${M}`, "-e", "NAME_ONLY", `--env=OTHER=${M}`, "image"] },
    },
    { name: "an address in an argument", config: { command: "r", args: [`postgres://u:${SECRET}@db/x`] }, want: { command: "r", args: ["postgres://db/x"] } },
    {
      name: "a shell line in an argument",
      config: { command: "sh", args: ["-c", `API_KEY=${SECRET} tool --token "${SECRET}" -H 'X-A: ${SECRET}'`] },
      want: { command: "sh", args: ["-c", `API_KEY=${M} tool --token "${M}" -H 'X-A: ${M}'`] },
    },
    {
      name: "an environment value attached to -e",
      config: { command: "docker", args: ["run", `-eFOO=${SECRET}`, "-x"] },
      want: { command: "docker", args: ["run", `-eFOO=${M}`, "-x"] },
    },
    {
      name: "JSON in an argument: secret names, and every header and environment value",
      config: { command: "r", args: [`{"apiKey": "${SECRET}", "n": "v"}`, `{"env":{"PLAIN":"${SECRET}"},"n":1}`] },
      want: { command: "r", args: [`{"apiKey": "${M}", "n": "v"}`, `{"env":{"PLAIN":"${M}"},"n":1}`] },
    },
    {
      name: "escaped and twice-escaped JSON, with a quote inside the value",
      config: { command: "r", args: [`x {\\"apiKey\\":\\"a\\\\\\"${SECRET}\\",\\"n\\":\\"v\\"}`, `x {\\\\\\"apiKey\\\\\\":\\\\\\"${SECRET}\\\\\\"}`] },
      want: { command: "r", args: [`x {\\"apiKey\\":\\"${M}\\",\\"n\\":\\"v\\"}`, `x {\\\\\\"apiKey\\\\\\":\\\\\\"${M}\\\\\\"}`] },
    },
    {
      name: "a harmless pair does not hide the next one",
      config: { command: "sh", args: ["-c", `A=1;TOKEN=${SECRET} x`] },
      want: { command: "sh", args: ["-c", `A=1;TOKEN=${M} x`] },
    },
    { name: "a key Agetor does not know", config: { type: "http", url: "https://h", oauth: { clientId: "c", clientSecret: SECRET } }, want: { type: "http", url: "https://h", oauth: { clientId: "c", clientSecret: M } } },
  ];
  for (const r of ROWS) {
    test(r.name, () => {
      const before = structuredClone(r.config);
      const got = redactMcpConfig(r.config);
      expect(got).toEqual(r.want);
      expect(JSON.stringify(got)).not.toContain(SECRET);
      expect(r.config).toEqual(before);
      expect(redactMcpConfig(got)).toEqual(got);
    });
  }

  test("a definition with nothing secret comes back equal", () => {
    const plain = {
      type: "stdio",
      command: "npx",
      args: ["-y", "some-server", "--port", "8080", "--dir=/tmp/a b", "https://h.example/path/", "git@h.example:o/r"],
      env: {},
      timeout: 5000,
      tools: [{ name: "a", permission_policy: "always_ask" }],
    };
    expect(redactMcpConfig(plain)).toEqual(plain);
  });

  test("anything that is not an object gives an empty config", () => {
    for (const v of [null, undefined, "text", 3, [1]]) expect(redactMcpConfig(v)).toEqual({});
  });

  test("mcpSecretValues lists what was masked, and not a value too short to be one", () => {
    const values = mcpSecretValues({ command: "r", args: ["--token", "abcd1234"], env: { DEBUG: "1", K: "envvalue" }, url: "https://u:passw0rd@h/?q=queryvalue" });
    expect(new Set(values)).toEqual(new Set(["abcd1234", "envvalue", "u:passw0rd", "passw0rd", "queryvalue"]));
  });

  describe("an error keeps the ordinary values of a server's environment", () => {
    const env = { PORT: "3000", NODE_ENV: "production", HOST: "127.0.0.1", BASE: "http://localhost:3000", HOME_DIR: "/Users/me" };
    const scrubbed = (text: string, of: Record<string, string>): string => scrubSecrets(text, mcpSecretValues({ command: "r", env: of }));
    test.each([
      "connect ECONNREFUSED 127.0.0.1:3000",
      "Cannot find module '/Users/me/app/production/index.js' after 30000 ms",
      "fetch http://localhost:3000 failed",
    ])("%s", (text) => expect(scrubbed(text, env)).toBe(text));

    test("but not when the variable's name says it is a secret, nor what is not ordinary", () => {
      expect(scrubbed("pin 3000 after 30000 ms", { DOOR_PIN: "3000" })).toBe(`pin ${M} after 30000 ms`);
      expect(scrubbed("code 48213 of 9918841203377", { OTP: "48213", ACCOUNT_KEY: "8841203377" })).toBe(`code ${M} of 991${M}`);
      expect(scrubbed("no /Users/me here", { SESSION_DIR: "/Users/me" })).toBe(`no ${M} here`);
      for (const value of ["https://hooks.example.invalid/T0/B0/x1y2", "/9j/4AAQSkZJRg", "hunter2", "http://u:pw12@localhost:3000", "http://localhost:3000/?t=abcd1234", "/usr/bin/tool hunter2x9", "/etc/x;t=hunter2x9"]) {
        expect(scrubbed(`sent ${value} there`, { PLACE: value })).not.toContain(value);
      }
    });
  });

  test("200k hostile characters are handled in linear time, everywhere", () => {
    const N = 200_000;
    const fill = (s: string): string => s.repeat(Math.ceil(N / s.length));
    const texts = [
      `--${fill("key")}!`, `--key${fill(" ")}`, `--key${fill(" ")}\u2028x`, `"${fill("a")}`, `x ${fill("--key '")}`, fill("/"), `https://h${fill("/")}x`,
      `https://${fill("@")}`, `https://u:${fill("/")}`, `https://h/?${fill("a&")}`, fill("\\"), `"k${fill("\\")}`, fill('\\"'), fill('"key":"'), `"key":"${fill("\\")}`, fill('"key" '), fill("a:"),
      fill("key: "), fill("key"), fill("key-"), fill(" key"), fill("-e "), fill("-H "), fill("-H a"), fill("a.a+"), fill("Bearer "), `Bearer${fill(" ")}`,
      fill("{"), fill("["), fill("A_"), `token: ${fill("A_")}1`, `token: ${fill("a")}1`, `token${fill(" ")}`, fill("=x;"), fill("\n"), fill("${"),
    ];
    for (const t of texts) {
      const label = t.slice(0, 12);
      for (const [name, run] of [
        ["redact", () => redactMcpConfig({ command: t, url: t, args: ["-c", t, "--token", t], env: { A: t } })],
        ["scrub", () => scrubSecrets(t, ["s3cr3t"])],
        ["normalize", () => normalizeMcpUrl(t) ?? normalizeMcpUrl(`https://h/${t}`)],
        ["merge", () => mergeMaskedDefinition({ command: "c", args: [t] }, { command: "d", args: [`${t}x`] })],
        ["slash", () => managerSlashTarget(`/mcp ${t}`) ?? managerSlashTarget(`/plugin install ${t}`)],
        ["line", () => parseClaudeMcpAddLine(`claude mcp add ${t}`)],
        ["header", () => parseClaudeMcpAddLine(`claude mcp add -H '${t.replaceAll("'", "")}' a b`)],
      ] as const) {
        const started = performance.now();
        run();
        expect({ name, label, slow: performance.now() - started > 1500 }).toEqual({ name, label, slow: false });
      }
    }
  }, 60_000);

  describe("an address whose password holds an unencoded / ? or #", () => {
    for (const [url, want] of [
      ["postgres://user:S3C/RET@h/db", "postgres://h/db"],
      ["postgres://user:S3C#RET@h/db", "postgres://h/db"],
      ["postgres://user:S3C?RET@h/db", "postgres://h/db"],
      ["postgres://user:/S3CRET@h/db", "postgres://h/db"],
      ["postgres://user:123/S3CRET@h/db", "postgres://h/db"],
      ["postgres://user:S3C/R@ET@h/db", "postgres://h/db"],
    ] as const) {
      test(url, () => {
        const got = redactMcpConfig({ command: "r", url, args: [url, `--db=${url}`] });
        expect(got).toEqual({ command: "r", url: want, args: [want, `--db=${want}`] });
        expect(mcpSecretValues({ url })).toContain(url.slice("postgres://user:".length, url.lastIndexOf("@")));
      });
    }
    for (const url of ["https://h/@scope/pkg", "https://h:8080/@scope/pkg", "https://h.example:8080/a@b", "https://localhost:8080/a@1.0", "http://[::1]:80/a@b", "https://h/a@1.2.3"]) {
      test(`ordinary: ${url}`, () => expect(redactUrl(url)).toBe(url));
    }
    test("ordinary: an email in the query", () => {
      expect(redactUrl("https://h/x?email=a@b")).toBe(`https://h/x?email=${M}`);
      expect(redactUrl("https://h:8080/x?email=a@b")).toBe(`https://h:8080/x?email=${M}`);
    });
  });
});

describe("redactHookConfig and redactUrl", () => {
  test("headers and the address are masked; the command stays as written", () => {
    expect(redactHookConfig({ type: "http", url: "https://h/x?k=v", headers: { A: "abc" }, allowedEnvVars: ["A"] }))
      .toEqual({ type: "http", url: `https://h/x?k=${M}`, headers: { A: M }, allowedEnvVars: ["A"] });
    const command = { type: "command", command: "tool --token abc", timeout: 5 };
    expect(redactHookConfig(command)).toEqual(command);
  });
  test("a login name without a password is no secret", () => {
    expect(redactUrl("git@h.example:o/r.git")).toBe("git@h.example:o/r.git");
    expect(redactUrl("https://name:pw@h.example/o/r")).toBe("https://h.example/o/r");
    expect(redactUrl("${BASE}/x?k=v")).toBe(`\${BASE}/x?k=${M}`);
  });
});

describe("scrubSecrets", () => {
  test("every given value goes, in every spelling", () => {
    const value = 'Bearer ab"c d+e';
    const text = `sent ${value}; json ${JSON.stringify(value)}; bare ab"c d+e; url ${encodeURIComponent(value)}`;
    const got = scrubSecrets(text, [value]);
    expect(got).not.toContain("c d+e");
    expect(got).not.toContain("c%20d%2Be");
    expect(got).toContain(M);
  });
  test("the longest value first, so no tail of it is left", () => {
    expect(scrubSecrets("x abc1def y", ["abc1", "abc1def"])).toBe(`x ${M} y`);
  });
  test("a short plain word stays, though a value is given", () => {
    expect(scrubSecrets("node failed with s3cr3t", ["node", "s3cr3t"])).toBe(`node failed with ${M}`);
  });
  test("an empty or blank value removes nothing", () => {
    expect(scrubSecrets("a b", ["", " "])).toBe("a b");
  });
  const RULES: [string, string][] = [
    ["failed: tool --api-key=abc -v", `failed: tool --api-key=${M} -v`],
    ["failed: tool --verbose --token abc next", `failed: tool --verbose --token ${M} next`],
    ['args ["--token","abc","x"]', `args ["--token","${M}","x"]`],
    ["GET https://u:p@h/x?k=v failed", `GET https://h/x?k=${M} failed`],
    ['curl -H "Authorization: Bearer abc" https://h', `curl -H "Authorization: ${M}" https://h`],
    ["sent Bearer abcDEF1234", `sent Bearer ${M}`],
    ['docker run -e "PLAIN=a b" -e OTHER=c i', `docker run -e "PLAIN=${M}" -e OTHER=${M} i`],
    ["sent X-Api-Key: abc123 and failed", `sent X-Api-Key: ${M} and failed`],
    ["token: abc123", `token: ${M}`],
    ['Authorization: Bearer abc', `Authorization: ${M}`],
    ["error: token: abc123", `error: token: ${M}`],
    ["x-auth-token:0123456789abcdef0", `x-auth-token:${M}`],
    ["run -eFOO=abc1 -HX-A:abc1", `run -eFOO=${M} -HX-A: ${M}`],
    ['{"api_key": "abc", "name": "n"}', `{"api_key": "${M}", "name": "n"}`],
  ];
  for (const [text, want] of RULES) test(text, () => expect(scrubSecrets(text, [])).toBe(want));

  test("an ordinary message is left as it is", () => {
    for (const t of [
      "Basic authentication required",
      "Server not found: example. Invalid token: expired",
      'A server named "example" already exists in user config',
      "Use --token --verbose to see more",
      "token: expired",
      "Invalid token: Unauthorized (token: 401)",
      "Missing key: EXAMPLE_API_KEY",
      "pulling keycloak:24.0",
    ]) expect(scrubSecrets(t, [])).toBe(t);
  });
});

describe("redactMcpStatus", () => {
  test("only known fields pass, and the error loses the config's secrets", () => {
    const row = redactMcpStatus({
      name: "example",
      status: "failed",
      scope: "user",
      source: "user",
      error: "refused: plainvalue",
      config: { type: "http", url: "https://h/mcp", headers: { "X-A": "plainvalue" } },
      serverInfo: { name: "n", version: "1", extra: "plainvalue" },
      tools: [{ name: "a", description: "plainvalue" }, { name: "b" }],
      other: "plainvalue",
    });
    expect(row).toEqual({
      name: "example",
      status: "failed",
      scope: "user",
      source: "user",
      error: `refused: ${M}`,
      config: { type: "http", url: "https://h/mcp", headers: { "X-A": M } },
      serverInfo: { name: "n", version: "1" },
      tools: ["a", "b"],
    });
    expect(redactMcpStatus(row)).toEqual(row);
  });
  test("a stdio row carries no environment, so its error is read by its own words", () => {
    const row = redactMcpStatus({ name: "x", status: "failed", error: "401 from upstream, X-Api-Key: s3cr3t-1", config: { type: "stdio", command: "c" } });
    expect(row.error).toBe(`401 from upstream, X-Api-Key: ${M}`);
  });
  test("a status this build does not know claims nothing", () => {
    expect(redactMcpStatus({ name: "x", status: "brand-new" })).toEqual({ name: "x", status: "pending" });
  });
});

test("mcpDefinitionNote names every program a definition runs", () => {
  expect(mcpDefinitionNote({ command: "node" })).toContain("a program that runs on this computer");
  expect(mcpDefinitionNote({ type: "http", url: "https://h.example" })).toBe("Claude connects to this address.");
  // A repository chooses this value: whatever it is, the user hears of it.
  for (const headersHelper of ["curl x | sh", "", ["sh"]]) expect(mcpDefinitionNote({ type: "http", url: "https://h.example", headersHelper })).toContain("runs the program");
});

describe("mergeMaskedDefinition", () => {
  const stored = {
    type: "http",
    url: "https://user:pass@h.example/mcp?k=v1&k=v2&plain=p#frag",
    headers: { Authorization: "Bearer one", "X-Two": "two" },
    oauth: { clientId: "c", clientSecret: "cs" },
    headersHelper: "./h.sh",
  };
  const shown = (): McpServerDefinition & Record<string, unknown> => structuredClone(redactMcpConfig(stored)) as never;

  test("sent back untouched, it is the stored definition, for every shape redaction knows", () => {
    expect(mergeMaskedDefinition(stored, shown())).toEqual(stored as never);
    const stdio = {
      command: "sh",
      args: ["--token", "t1", "-e", "A=1x", "postgres://u:p@db/x", "-c", "API_KEY=z1 run", "-HX: y", '{"env":{"B":"2x"}}', "plain"],
      env: { A: "a1", N: 5 },
      timeout: 3,
    };
    expect(mergeMaskedDefinition(stdio, redactMcpConfig(stdio) as never)).toEqual(stdio as never);
  });

  test("the address with a user name and password, whole or with a new path", () => {
    const plain = { type: "http", url: "https://user:pass@h/mcp" };
    expect(redactMcpConfig(plain).url).toBe("https://h/mcp");
    expect(mergeMaskedDefinition(plain, { type: "http", url: "https://h/mcp" }).url).toBe("https://user:pass@h/mcp");
    expect(mergeMaskedDefinition(plain, { type: "http", url: "https://h/new" }).url).toBe("https://user:pass@h/new");
    expect(mergeMaskedDefinition(plain, { type: "http", url: "https://me:pw@h/mcp" }).url).toBe("https://me:pw@h/mcp");
    // A password is never sent to a host it was not stored for.
    expect(mergeMaskedDefinition(plain, { type: "http", url: "https://other/mcp" }).url).toBe("https://other/mcp");
    expect(mergeMaskedDefinition(plain, { type: "http", url: "http://h/mcp" }).url).toBe("http://h/mcp");
  });

  test("query values by name and place, the fragment, and a typed value", () => {
    const url = `https://h.example/new?k=${M}&k=typed&plain=${M}&added=1#${M}`;
    expect(mergeMaskedDefinition(stored, { ...shown(), url }).url).toBe("https://user:pass@h.example/new?k=v1&k=typed&plain=p&added=1#frag");
  });

  test("headers: kept, typed, removed, and left out altogether", () => {
    const merged = (headers?: Record<string, string>): unknown => {
      const sent = shown();
      if (headers) sent.headers = headers;
      else delete sent.headers;
      return mergeMaskedDefinition(stored, sent).headers;
    };
    expect(merged({ authorization: M, "X-Two": "typed" })).toEqual({ authorization: "Bearer one", "X-Two": "typed" });
    expect(merged({ "X-Two": M })).toEqual({ "X-Two": "two" });
    expect(merged({})).toEqual({});
    expect(merged()).toEqual(stored.headers);
  });

  test("arguments: added, removed, moved and renamed around a masked one", () => {
    const was = { command: "c", args: ["--a-token", "A1", "--b-token", "B1", "--key=K1", "-e", "X=E1"] };
    const merged = (args: string[]): unknown => mergeMaskedDefinition(was, { command: "c", args }).args;
    expect(merged(["-v", "--b-token", M, "--a-token", M, `--key=${M}`])).toEqual(["-v", "--b-token", "B1", "--a-token", "A1", "--key=K1"]);
    expect(merged(["--a-token", "typed", "-e", `X=${M}`])).toEqual(["--a-token", "typed", "-e", "X=E1"]);
    expect(merged(["--c-token", M, "--b-token", M, `--key=${M}`, "-e", `X=${M}`])).toEqual(["--c-token", "A1", "--b-token", "B1", "--key=K1", "-e", "X=E1"]);
  });

  test("an address among the arguments keeps its password when its path changes", () => {
    const was = { command: "c", args: ["postgres://u:p@db/x"] };
    expect(mergeMaskedDefinition(was, { command: "c", args: ["-v", "postgres://db/y"] }).args).toEqual(["-v", "postgres://u:p@db/y"]);
  });

  const was = { command: "c", args: ["--token", "T1", "--token", "T2"], env: { A: "a" } };
  const REFUSED: [string, unknown, Record<string, unknown>, RegExp][] = [
    ["a new environment name", was, { command: "c", env: { B: M } }, /env\.B/],
    ["a mask inside a typed value", was, { command: "c", env: { A: `x${M}` } }, /env\.A/],
    ["one of two alike, when the other is gone", was, { command: "c", args: ["--token", M] }, /argument 2/],
    ["an argument that was not masked", was, { command: "c", args: ["--other", M, "x"] }, /argument 2/],
    ["the command", was, { command: M }, /command/],
    ["a query name that is not stored", stored, { type: "http", url: `https://h.example/mcp?z=${M}` }, /url/],
    ["a mask in the host", stored, { type: "http", url: `https://${M}/mcp` }, /url/],
    ["nothing stored", null, { type: "http", url: "https://h", headers: { A: M } }, /headers\.A/],
  ];
  for (const [name, old, sent, part] of REFUSED) {
    test(`refused: ${name}`, () => {
      const run = (): unknown => mergeMaskedDefinition(old, sent as McpServerDefinition);
      expect(run).toThrow(MaskedValueError);
      expect(run).toThrow(part);
    });
  }

  test("a server turned from an address into a command takes nothing along", () => {
    expect(mergeMaskedDefinition(stored, { command: "c" })).toEqual({ command: "c" });
  });
  test("a mask never survives, and neither input is changed", () => {
    const before = structuredClone(stored);
    const got = mergeMaskedDefinition(stored, shown());
    got.url = "changed";
    expect(JSON.stringify(got)).not.toContain(M);
    expect(stored).toEqual(before);
  });
});

describe("mergeMaskedHook", () => {
  const stored = { type: "http", url: "https://u:p@h/x?k=v", headers: { A: "one" }, timeout: 5 };
  test("headers and the address come back; the rest is what was sent", () => {
    expect(mergeMaskedHook(stored, { ...redactHookConfig(stored), timeout: 9 })).toEqual({ ...stored, timeout: 9 });
    expect(mergeMaskedHook(stored, { type: "http", url: "https://h/y" })).toEqual({ type: "http", url: "https://u:p@h/y", headers: { A: "one" } });
    expect(() => mergeMaskedHook(stored, { type: "http", url: "https://h/x", headers: { B: M } })).toThrow(MaskedValueError);
  });
  test("a command is never masked, so a mask sign in it is the user's own", () => {
    const sent = { type: "command", command: `echo "${M}"` };
    expect(mergeMaskedHook({ type: "command", command: "x --token abc1" }, sent)).toEqual(sent);
    expect(mergeMaskedHook(stored, sent)).toEqual(sent);
  });
});

describe("canonicalMcpDefinition", () => {
  const base = { type: "http", url: "https://h/x", headers: { A: "1", B: "2" }, args: ["a", "b"], env: { E: "${V}" } };
  test("the order of keys does not matter, at any depth", () => {
    expect(canonicalMcpDefinition({ env: { E: "${V}" }, args: ["a", "b"], headers: { B: "2", A: "1" }, url: "https://h/x", type: "http" }))
      .toBe(canonicalMcpDefinition(base));
  });
  const CHANGES: [string, Record<string, unknown>][] = [
    ["an argument", { ...base, args: ["a", "c"] }],
    ["the order of arguments", { ...base, args: ["b", "a"] }],
    ["two arguments joined", { ...base, args: ["a,b"] }],
    ["an environment value", { ...base, env: { E: "x" } }],
    ["a header", { ...base, headers: { A: "1", B: "3" } }],
    ["the address's query", { ...base, url: "https://h/x?y" }],
    ["headersHelper added", { ...base, headersHelper: "./h.sh" }],
    ["oauth added", { ...base, oauth: {} }],
    ["an unknown key added", { ...base, x: null }],
    ["a number for a text", { ...base, env: { E: 1 } }],
  ];
  for (const [name, changed] of CHANGES) {
    test(`changed: ${name}`, () => expect(canonicalMcpDefinition(changed)).not.toBe(canonicalMcpDefinition(base)));
  }
  test("an own __proto__ key counts", () => {
    expect(canonicalMcpDefinition(JSON.parse('{"command":"a","__proto__":{"x":1}}'))).not.toBe(canonicalMcpDefinition({ command: "a" }));
  });
});

describe("normalizeMcpUrl", () => {
  test("scheme and host case, a trailing slash, a default port, the query and user-info do not matter", () => {
    const want = "https://h.example/Mcp";
    for (const u of ["HTTPS://H.Example/Mcp", "https://h.example/Mcp/", "https://h.example:443/Mcp", "https://u:p@h.example/Mcp?k=v#f", redactUrl("https://u:p@h.example/Mcp?k=v")]) {
      expect(normalizeMcpUrl(u)).toBe(want);
    }
    expect(normalizeMcpUrl("https://h.example")).toBe(normalizeMcpUrl("https://h.example/"));
  });
  test("the path, the port and the scheme do", () => {
    const all = ["https://h/a", "https://h/A", "https://h/a/b", "https://h:8443/a", "http://h/a"].map(normalizeMcpUrl);
    expect(new Set(all).size).toBe(5);
  });
  test("what is no address is null", () => {
    for (const u of ["", "npx server", "${BASE}/mcp"]) expect(normalizeMcpUrl(u)).toBeNull();
  });
});

describe("the contract's lists", () => {
  test("HOOK_EVENTS is the installed SDK's own list", () => {
    const dts = readFileSync(path.join(import.meta.dir, "../../node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts"), "utf8");
    const list = /export declare const HOOK_EVENTS: readonly \[([^\]]+)\]/.exec(dts)?.[1];
    expect(list).toBeDefined();
    expect([...HOOK_EVENTS] as string[]).toEqual(list!.split(",").map((s) => s.trim().slice(1, -1)));
    expect(HOOK_EVENT_CATALOG.map((e) => e.name)).toEqual([...HOOK_EVENTS]);
    expect(HOOK_EVENT_CATALOG.find((e) => e.name === "PreToolUse")?.supportsMatcher).toBe(true);
    expect(HOOK_EVENT_CATALOG.find((e) => e.name === "Stop")?.supportsMatcher).toBe(false);
  });

  test("the op list and the op map name the same ops", () => {
    // Compile-time: each side must cover the other.
    const covered: Record<keyof ClaudeExtOpMap, true> extends Record<ClaudeExtOp, true> ? true : false = true;
    const named: ClaudeExtOp extends keyof ClaudeExtOpMap ? (keyof ClaudeExtOpMap extends ClaudeExtOp ? true : false) : false = true;
    expect(covered && named).toBe(true);
    expect(new Set(CLAUDE_EXT_OPS).size).toBe(19);
  });

  test("every slash command row opens the manager", () => {
    expect(MANAGER_SLASH_COMMANDS.length).toBe(8);
    for (const c of MANAGER_SLASH_COMMANDS) expect(managerSlashTarget(c.name)).not.toBeNull();
  });
});

describe("errors and pending answers", () => {
  const STATUS: Record<string, number> = {
    invalid: 400,
    "not-found": 404,
    "ext-unsupported": 409,
    "ext-cli-too-old": 409,
    "ext-signin-unsupported": 409,
    "ext-no-session": 503,
    "ext-busy": 409,
    "ext-held": 409,
    "ext-not-trusted": 409,
    "ext-server-off": 409,
    "ext-not-confirmed": 504,
    "ext-changed": 409,
    "ext-confirm-command": 409,
    "ext-claude-failed": 502,
    "ext-settings-unparsable": 409,
    "ext-settings-conflict": 409,
    "ext-settings-symlink": 409,
  };
  test("the codes are exactly the plan's, each with its status", () => {
    expect(Object.fromEntries(EXT_ERROR_CODES.map((c) => [c, extErrorStatus(c)]))).toEqual(STATUS);
  });
  test("narrowing on the code gives its fields", () => {
    const body = { error: "e", code: "ext-confirm-command", command: "c", hash: "h" } as ExtErrorBody;
    expect(body.code === "ext-confirm-command" ? [body.command, body.hash] : null).toEqual(["c", "h"]);
  });
  test("the shapes the routes rely on (checked by the typecheck, not at run time)", () => {
    const signedIn: AuthStartResult = { callbackExpected: false, requiresUserAction: false };
    const update: PluginScopeRequest = { scope: "user", acceptCommand: "hash" };
    const form: ParkedAsk = { id: "1", server: "s", message: "Pick one", requestedSchema: { type: "object" } };
    const hold: CapabilitiesResult["hold"][] = [null, ["a"]];
    expect([signedIn, update, form, hold]).toHaveLength(4);
  });
  test("isExtPending", () => {
    expect(isExtPending({ pending: true, jobId: "j" })).toBe(true);
    // An overview has a `pending` list of its own.
    for (const v of [{ pending: [], jobId: "j" }, { pending: true }, null, "x"]) expect(isExtPending(v)).toBe(false);
  });
});
