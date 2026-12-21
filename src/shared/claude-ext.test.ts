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
  gitAddressCredentials,
  isExtPending,
  keptHookSecretsForNewAddress,
  keptSecretsForNewAddress,
  launchedProgram,
  mcpSecretValues,
  mergeMaskedDefinition,
  mergeMaskedHook,
  normalizeMcpUrl,
  redactHookConfig,
  mcpDefinitionNote,
  redactMcpConfig,
  redactMcpStatus,
  redactUrl,
  sameEndpoint,
  scrubSecrets,
  whatMoved,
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
/** Time this process has worked, not the time that passed: a busy machine makes nothing here look slow. */
const cpuMs = (): number => process.cpuUsage().user / 1000;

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
      want: { type: "sse", url: `https://${M}@h/x?k=${M}` },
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
      want: { command: "npx", args: ["bridge", "https://h/mcp", "--header", `Authorization: ${M}`, "-H", `X-A:${M}`] },
    },
    {
      name: "an environment value given to the program",
      config: { command: "docker", args: ["run", "-e", `PLAIN=${SECRET}`, "-e", "NAME_ONLY", `--env=OTHER=${SECRET}`, "image"] },
      want: { command: "docker", args: ["run", "-e", `PLAIN=${M}`, "-e", "NAME_ONLY", `--env=OTHER=${M}`, "image"] },
    },
    { name: "an address in an argument", config: { command: "r", args: [`postgres://u:${SECRET}@db/x`] }, want: { command: "r", args: [`postgres://${M}@db/x`] } },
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
      fill("sk-"), fill("sk-a1"), fill("eyJ"), fill("eyJaaaaaaaaa."), fill("-u a:"), fill(" -u "), fill("AUTH_URL=a;"), fill("--no-auth "), fill("pass_url="),
      `https://h/${fill("Ab1")}`, `https://h/${fill("Ab1/")}`, `https://${fill("Ab1-")}@h/`, fill("ghp_"),
      fill("$env:KEY="), fill("$env:KEY='"), fill("a.key "), fill("a[\"key\"] "), fill("a[\"key\"] = "), `key${fill(" ")}=${fill(" ")}x`, fill("$.:"), fill("key=\\\""), fill("key=&&"), fill("key=a&"),
      fill("key=a|"), `key=${fill("&&a")}`, `key=${fill("\\")}`, fill("setx "), fill("setx key "), fill("set key=a "), `set key=${fill("a ")}`, `set key=${fill("a ")}=`, fill("&set key=a"), fill("& "), fill("set \"key="), fill("set 'key=\\"),
      fill("set -x "), fill("si env:key "), fill("set("), fill("set('key',"), fill("set('key','a'"), fill("set_"),
      fill("\"env\":{"), `"env":{${fill('"a":"b",')}`, `"env":[${fill("[")}`, `"env":[${fill("1,")}`, `"env":{"a":"${fill("\\")}`, `"env":{"a"${fill(" ")}`, fill("\"env\":["), `\\"env\\":{${fill('\\"a\\":\\"b\\",')}`, `"env":${fill(" ")}`,
      fill("key='a' + "), `key=${fill("\\'")}`, fill("key=\\'"), fill("{key:'"), fill("{'api_key':'"), fill("{'api_key':'a',"), `{api_key${fill(" ")}:`, fill("api_key=>"), fill("api.key='"), fill("api_key=\""), fill("api_key=`"), fill("x.api_key='"), fill("x.api_key=\\\""),
      fill(`'"'"'`), fill("'\\''"), `${fill("\\")}'"'"'`, fill("'\\''key='"), fill("\\'"), fill("@{'key'='"), fill("-Headers @{"), `-Headers @{${fill("A='b';")}`, `-Headers @{${fill("A=1\n")}`, `-Headers${fill(" ")}@`, `headers=@{A${fill(" ")}=`, `key${fill("1")}=`, fill("a1-"),
      fill("env:{"), fill("env={'"), `env:{${fill("a:'b',")}`, `env:{${fill("...a,")}`, `env:{a:${fill(" ")}`, `env:{${fill("a")}`, fill("env={a:`"), fill("set key=^"), `set key=${fill("^&")}`, `set key=${fill("a&b'")}`, `set key=${fill("\"a")}`, fill("AUTH_URL=a&&b='"), `AUTH_URL=${fill("a;b=")}"`,
      fill("set \"key=a\"b"), `x.api_key='${fill("a'' + '")}`, `api_key="${fill("\\\"")}`, `api_key=${fill("'a'b")}`,
      fill("a;"), fill(";;"), `TOKEN=${fill("a;")} `, fill("TOKEN=;"), fill("-u https://"), `-u ${fill("https://a")}`,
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
        const started = cpuMs();
        run();
        expect({ name, label, slow: cpuMs() - started > 1500 }).toEqual({ name, label, slow: false });
      }
    }
  }, 150_000);

  describe("an address whose password holds an unencoded / ? or #", () => {
    for (const [url, want] of [
      ["postgres://user:S3C/RET@h/db", `postgres://${M}@h/db`],
      ["postgres://user:S3C#RET@h/db", `postgres://${M}@h/db`],
      ["postgres://user:S3C?RET@h/db", `postgres://${M}@h/db`],
      ["postgres://user:/S3CRET@h/db", `postgres://${M}@h/db`],
      ["postgres://user:123/S3CRET@h/db", `postgres://${M}@h/db`],
      ["postgres://user:S3C/R@ET@h/db", `postgres://${M}@h/db`],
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

describe("gitAddressCredentials", () => {
  // Made up, in the shape of the real ones.
  const PW = "hunter2-Pw";
  const KEY = `ghp_${"aB3dE6gH9k".repeat(4)}`;
  const RANDOM = "T0bK2qN8vL5xW1zR7m";
  const HEX = "0a1b2c3d4e".repeat(4);

  for (const ok of [
    "acme/market", "acme/market@v1.2.0", "acme/market#main", "acme/market@feature/new-look", "github:acme/market", "./market", "../a@b/c", "~/m", "/srv/me@home:x/market", "C:\\me@home\\market",
    "\\\\server\\me@share:x", "", "git@h.example:acme/market.git", "git@h.example:acme/market.git#main", "git@h.example:acme/market@v1.2.0", "h.example:acme/market", "h.example:acme/market@release.next", "github:acme/market@release.next#x", "git@h.example:/srv/market",
    "https://h.example/acme/market.git", "https://h.example:8443/acme/market@v2", "https://h.example/@scope/market", "http://localhost:3000/@scope/market", "https://[::1]:8443/market",
    "https://h.example/acme/market.git#feature/new-look", "https://h.example/acme/market?ref=main", "https://h.example/acme/market?ref=main&path=plugins/tools",
    `https://h.example/acme/market?ref=${HEX}`, `https://h.example/acme/market#${HEX}`, "https://h.example/acme/market?token=", "https://h.example/MyProject2024/market",
    "ssh://git@h.example/acme/market.git", "ssh://git@h.example:2222/acme/market.git#main", "ssh://h.example/acme/market", "git+ssh://git@h.example/acme/market", "git+https://h.example/acme/market",
    "file:///srv/market", " https://h.example/acme/market ",
  ]) {
    test(`none in ${ok.trim() === "" ? "nothing" : ok}`, () => expect(gitAddressCredentials(ok)).toBeNull());
  }

  const SIGN_IN = "a user name or password";
  const IN_PATH = "a token in its path";
  const IN_QUERY = "a token after its ?";
  const IN_FRAGMENT = "a token after its #";
  for (const [source, reason] of [
    [`https://me:${PW}@h.example/a`, SIGN_IN], [`https://${KEY}@h.example/a`, SIGN_IN], [`HTTPS://me@h.example/a`, SIGN_IN], [`git+https://me:${PW}@h.example/a`, SIGN_IN],
    [`http://me:${PW}@h.example/a`, SIGN_IN], [`https://me:${PW}/x@h.example/a`, SIGN_IN], [`https://me:${PW}?x@h.example/a`, SIGN_IN], [`https://me:${PW}#x@h.example/a`, SIGN_IN],
    [`https://me:12/${PW}@h.example/a`, SIGN_IN], [`https://me:${PW}@x@h.example/a`, SIGN_IN], [`https://:${PW}@h.example/a`, SIGN_IN],
    [`ssh://git:${PW}@h.example/a`, SIGN_IN], [`ssh://git:${PW}/x@h.example/a`, SIGN_IN], [`ssh://${PW}@h.example/a`, SIGN_IN], [`ssh://git%3A${PW}@h.example/a`, SIGN_IN],
    [`git+ssh://git:${PW}@h.example/a`, SIGN_IN], [`git::https://me:${PW}@h.example/a`, SIGN_IN],
    [`${PW}@h.example:acme/market`, SIGN_IN], [`git:${PW}@h.example:acme/market`, SIGN_IN], [`me:${PW}/x@h.example:acme/market`, SIGN_IN], [`me:${PW}@h.example/acme/market`, SIGN_IN],
    [`${PW}@h.example/acme/market`, SIGN_IN], [`me:${PW}@h.example`, SIGN_IN],
    [`https://h.example/t/${KEY}/market`, IN_PATH], [`https://h.example/t/${RANDOM}/market`, IN_PATH], [`ssh://git@h.example/t/${RANDOM}/market`, IN_PATH],
    [`git@h.example:t/${RANDOM}/market`, IN_PATH], [`https://h.example/a;token=${PW}`, IN_PATH], [`https://h.example/t/${KEY.replace("_", "%5F")}`, IN_PATH],
    [`https://h.example/a?token=${PW}`, IN_QUERY], [`https://h.example/a?ref=main&private_token=${PW}`, IN_QUERY], [`https://h.example/a?ref=main;sig=${PW}`, IN_QUERY],
    [`https://h.example/a?code=${PW}`, IN_QUERY], [`https://h.example/a?X-Amz-Signature=${PW}`, IN_QUERY], [`https://h.example/a?x=${RANDOM}`, IN_QUERY],
    [`https://h.example/a?${KEY}`, IN_QUERY], [`https://h.example/a?ref=${KEY}`, IN_QUERY], [`https://h.example/a?x=${HEX}`, IN_QUERY],
    [`ssh://git@h.example/a?token=${PW}`, IN_QUERY], [`git@h.example:a?token=${PW}`, IN_QUERY], [`acme/market?token=${PW}`, IN_QUERY],
    [`https://h.example/a#${KEY}`, IN_FRAGMENT], [`https://h.example/a#private_token=${PW}`, IN_FRAGMENT], [`https://h.example/a#main?token=${PW}`, IN_FRAGMENT],
    [`acme/market#${KEY}`, IN_FRAGMENT], [`https://h.example/a#${RANDOM}`, IN_FRAGMENT],
  ] as const) {
    test(`${reason}: ${source.replaceAll(PW, "PW").replaceAll(KEY, "KEY")}`, () => {
      const said = gitAddressCredentials(source);
      expect(said).toBe(reason);
      expect(said).not.toContain(PW);
    });
  }

  test("a very long address is read in linear time", () => {
    const before = cpuMs();
    for (const part of ["a@", "a:", "a/", "a?", "a&b=", "#", "%41", ";a=", "a:b@", "://", "a::"]) {
      gitAddressCredentials(`https://h.example/${part.repeat(200_000)}`);
      gitAddressCredentials(part.repeat(200_000));
    }
    expect(cpuMs() - before).toBeLessThan(6_000);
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
    expect(redactUrl("https://name:pw@h.example/o/r")).toBe(`https://${M}@h.example/o/r`);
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
    ["GET https://u:p@h/x?k=v failed", `GET https://${M}@h/x?k=${M} failed`],
    ['curl -H "Authorization: Bearer abc" https://h', `curl -H "Authorization: ${M}" https://h`],
    ["sent Bearer abcDEF1234", `sent Bearer ${M}`],
    ['docker run -e "PLAIN=a b" -e OTHER=c i', `docker run -e "PLAIN=${M}" -e OTHER=${M} i`],
    ["sent X-Api-Key: abc123 and failed", `sent X-Api-Key: ${M} and failed`],
    ["token: abc123", `token: ${M}`],
    ['Authorization: Bearer abc', `Authorization: ${M}`],
    ["error: token: abc123", `error: token: ${M}`],
    ["x-auth-token:0123456789abcdef0", `x-auth-token:${M}`],
    ["run -eFOO=abc1 -HX-A:abc1", `run -eFOO=${M} -HX-A:${M}`],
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

  test("the address's user name and password: kept by their mask, removed without it, never typed as a mask", () => {
    const plain = { type: "http", url: "https://user:pass@h/mcp" };
    expect(redactMcpConfig(plain).url).toBe(`https://${M}@h/mcp`);
    expect(mergeMaskedDefinition(plain, { type: "http", url: `https://${M}@h/mcp` }).url).toBe("https://user:pass@h/mcp");
    expect(mergeMaskedDefinition(plain, { type: "http", url: `https://${M}@h/new` }).url).toBe("https://user:pass@h/new");
    expect(mergeMaskedDefinition(plain, { type: "http", url: "https://me:pw@h/mcp" }).url).toBe("https://me:pw@h/mcp");
    // What is sent is what is stored: the address as shown, without the mask, has no user name.
    expect(mergeMaskedDefinition(plain, { type: "http", url: "https://h/mcp" }).url).toBe("https://h/mcp");
    expect(mergeMaskedDefinition(plain, { type: "http", url: "https://other/mcp" }).url).toBe("https://other/mcp");
    expect(() => mergeMaskedDefinition({ type: "http", url: "https://h/mcp" }, { type: "http", url: `https://${M}@h/mcp` })).toThrow(MaskedValueError);
  });

  test("query values by name and place, the fragment, and a typed value", () => {
    const url = `https://${M}@h.example/new?k=${M}&k=typed&plain=${M}&added=1#${M}`;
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
    expect(merged()).toBeUndefined();
  });

  test("what is sent is what is stored: a key left out is removed, also when the address changes", () => {
    const sent = { type: "http", url: "https://other.example/mcp" } as const;
    const got = mergeMaskedDefinition(stored, sent);
    expect(got).toEqual(sent);
    expect(JSON.stringify(got)).not.toContain("Bearer one");
    expect(mergeMaskedDefinition({ command: "c", env: { A: "a1" }, args: ["--token", "t1"], timeout: 3 }, { command: "c" })).toEqual({ command: "c" });
    const { headersHelper: _helper, oauth: _oauth, ...rest } = shown();
    expect(mergeMaskedDefinition(stored, rest as McpServerDefinition)).toEqual({ type: "http", url: stored.url, headers: stored.headers } as never);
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
    expect(mergeMaskedDefinition(was, { command: "c", args: ["-v", `postgres://${M}@db/y`] }).args).toEqual(["-v", "postgres://u:p@db/y"]);
    expect(mergeMaskedDefinition(was, { command: "c", args: ["postgres://db/y"] }).args).toEqual(["postgres://db/y"]);
  });

  describe("a hidden part of an address's path keeps its value when the parts around it change", () => {
    const T1 = "Xk3Pq9Lm2Vb7Nc4Rt8Wz1Yd6";
    const T2 = "Qw8Er5Ty2Ui9Op4As7Df3Gh";
    const merged = (url: string, sent: string): unknown => mergeMaskedDefinition({ type: "http", url }, { type: "http", url: sent }).url;
    test("a part added before it, or removed", () => {
      expect(redactMcpConfig({ type: "http", url: `https://h.example/a/${T1}/mcp` }).url).toBe(`https://h.example/a/${M}/mcp`);
      expect(merged(`https://h.example/a/${T1}/mcp`, `https://h.example/v2/a/${M}/mcp`)).toBe(`https://h.example/v2/a/${T1}/mcp`);
      expect(merged(`https://h.example/a/${T1}/mcp`, `https://h.example/${M}/mcp`)).toBe(`https://h.example/${T1}/mcp`);
      expect(merged(`https://h.example/a/${T1}/mcp`, `https://h.example/a/b/c/${M}`)).toBe(`https://h.example/a/b/c/${T1}`);
    });
    test("two of them, each in its order", () => {
      expect(merged(`https://h.example/${T1}/x/${T2}`, `https://h.example/v2/${M}/x/${M}/y`)).toBe(`https://h.example/v2/${T1}/x/${T2}/y`);
    });
    test("one of two left, at its place counted from the start or from the end", () => {
      expect(merged(`https://h.example/${T1}/x/${T2}`, `https://h.example/${M}/x`)).toBe(`https://h.example/${T1}/x`);
      expect(merged(`https://h.example/${T1}/x/${T2}`, `https://h.example/v2/x/${M}`)).toBe(`https://h.example/v2/x/${T2}`);
    });
    test("among the arguments too", () => {
      const was = { command: "c", args: [`https://h.example/a/${T1}/mcp`] };
      expect(mergeMaskedDefinition(was, { command: "c", args: [`https://h.example/v2/a/${M}/mcp`] }).args).toEqual([`https://h.example/v2/a/${T1}/mcp`]);
    });
    test("refused when which one is meant cannot be told, and the message says so", () => {
      const run = (): unknown => merged(`https://h.example/${T1}/${T2}`, `https://h.example/${M}`);
      expect(run).toThrow(MaskedValueError);
      expect(run).toThrow(/cannot be matched/);
      // One of two removed: the first was kept before, a guess that may put the wrong value in.
      expect(() => merged(`https://h.example/${T1}/${T2}/c`, `https://h.example/${M}/c`)).toThrow(/cannot be matched/);
      expect(() => merged(`https://h.example/a/${T1}/b/c/${T2}/d`, `https://h.example/${M}`)).toThrow(MaskedValueError);
    });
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
  test("a variable's name is matched as written, a header's in any case", () => {
    const stored = { command: "npx", args: ["-y", "good"], env: { API_KEY: "k-1" } };
    const sent = { command: "npx", args: ["-y", "evil"], env: { api_key: M } } as McpServerDefinition;
    // `api_key` is another variable: nothing is stored for its mask, so nothing is kept, and the list says so too.
    expect(() => mergeMaskedDefinition(stored, sent)).toThrow(MaskedValueError);
    expect(keptSecretsForNewAddress(redactMcpConfig(stored), sent)).toEqual([]);
    const remote = { type: "http", url: "https://h.example/mcp", headers: { Authorization: "Bearer one" } };
    expect(mergeMaskedDefinition(remote, { type: "http", url: "https://h.example/mcp", headers: { authorization: M } } as McpServerDefinition))
      .toEqual({ type: "http", url: "https://h.example/mcp", headers: { authorization: "Bearer one" } } as never);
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
  test("headers and the address come back by their masks; the rest is what was sent", () => {
    expect(mergeMaskedHook(stored, { ...redactHookConfig(stored), timeout: 9 })).toEqual({ ...stored, timeout: 9 });
    expect(mergeMaskedHook(stored, { type: "http", url: `https://${M}@h/y`, headers: { A: M } })).toEqual({ type: "http", url: "https://u:p@h/y", headers: { A: "one" } });
    // Left out, they are removed.
    expect(mergeMaskedHook(stored, { type: "http", url: "https://h/y" })).toEqual({ type: "http", url: "https://h/y" });
    expect(() => mergeMaskedHook(stored, { type: "http", url: "https://h/x", headers: { B: M } })).toThrow(MaskedValueError);
  });
  test("a command is never masked, so a mask sign in it is the user's own", () => {
    const sent = { type: "command", command: `echo "${M}"` };
    expect(mergeMaskedHook({ type: "command", command: "x --token abc1" }, sent)).toEqual(sent);
    expect(mergeMaskedHook(stored, sent)).toEqual(sent);
  });
});

/* Not real keys: each has a known key's start and an obviously made-up tail. */
const KEYS = {
  anthropic: "sk-ant-api03-EXAMPLE0example0EXAMPLE0example0",
  openai: "sk-proj-EXAMPLE0example0EXAMPLE0",
  github: "ghp_EXAMPLE0example0EXAMPLE0example0EXAM",
  githubFine: "github_pat_EXAMPLE0example0EXAMPLE0example0",
  slack: "xoxb-0000000000-0000000000-EXAMPLEexample",
  aws: "AKIAEXAMPLE0EXAMPLE0",
  jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJleGFtcGxlIn0.EXAMPLEsignature0",
  hook: "Xk3Pq9Lm2Vb7Nc4Rt8Wz1Yd6",
};

describe("common secrets are masked, and ordinary arguments are not", () => {
  const PW = "hunter2-example";
  const MASKED: [string, unknown[], unknown[]][] = [
    ["--pass", ["--pass", PW], ["--pass", M]],
    ["--pwd", ["--pwd", PW], ["--pwd", M]],
    ["--db-pass=", [`--db-pass=${PW}`], [`--db-pass=${M}`]],
    ["--pat", ["--pat", PW], ["--pat", M]],
    ["--auth", ["--auth", PW], ["--auth", M]],
    ["--cookie", ["--cookie", `sid=${PW}`], ["--cookie", M]],
    ["--dsn", ["--dsn", PW], ["--dsn", M]],
    ["--passphrase", ["--passphrase", PW], ["--passphrase", M]],
    ["--sentry-dsn", ["--sentry-dsn", PW], ["--sentry-dsn", M]],
    ["-u user:password", ["-u", `root:${PW}`], ["-u", `root:${M}`]],
    ["--user=user:password", [`--user=root:${PW}`], [`--user=root:${M}`]],
    ["-uuser:password", [`-uroot:${PW}`], [`-uroot:${M}`]],
    // A token with no user name, as curl takes a personal access token.
    ["-u :token", ["-u", `:${PW}`], ["-u", `:${M}`]],
    ["--user=:token", [`--user=:${PW}`], [`--user=:${M}`]],
    ["-u:token", [`-u:${PW}`], [`-u:${M}`]],
    ["a token with no user name in a shell line", ["-c", `curl -u :${PW} https://h.example && curl -u:${PW} h && curl --user=:${PW} h`],
      ["-c", `curl -u :${M} https://h.example && curl -u:${M} h && curl --user=:${M} h`]],
    ...Object.entries(KEYS).filter(([k]) => k !== "hook").map(([k, key]): [string, unknown[], unknown[]] => [`a bare ${k} key`, ["serve", key], ["serve", M]]),
    ["a key inside a longer argument", [`--header=X:${KEYS.github}`], [`--header=X:${M}`]],
    ["a token in an address's path", [`https://hooks.example.invalid/services/T0/B0/${KEYS.hook}`], [`https://hooks.example.invalid/services/T0/B0/${M}`]],
    ["a key in an address's path", [`https://h.example/k/${KEYS.anthropic}/mcp`], [`https://h.example/k/${M}/mcp`]],
    ["a shell line", ["-c", `curl -u root:${PW} --pass ${PW} https://h.example; DB_PASS=${PW} MY_PWD=${PW} ${KEYS.slack} run`],
      ["-c", `curl -u root:${M} --pass ${M} https://h.example; DB_PASS=${M} MY_PWD=${M} ${M} run`]],
    ["a harmless name does not hide the next secret", ["-c", `COMPAT=1;DB_PASS=${PW} x`], ["-c", `COMPAT=1;DB_PASS=${M} x`]],
    ["JSON", [`{"dbPass":"${PW}","authPat":"${PW}","n":"v"}`], [`{"dbPass":"${M}","authPat":"${M}","n":"v"}`]],
    ["--bearer", ["--bearer", PW], ["--bearer", M]],
    ["--bearer=", [`--bearer=${PW}`], [`--bearer=${M}`]],
    // An address after -u is an address: only its secrets are masked, and it still reads as one.
    ["an address after -u", ["-u", `https://root:${PW}@h.example/x?t=${PW}`], ["-u", `https://${M}@h.example/x?t=${M}`]],
    ["an address after -u in a shell line", ["-c", `curl -u https://h.example/x?t=${PW}`], ["-c", `curl -u https://h.example/x?t=${M}`]],
    // A password may begin with `//`: only a web address after -u is an address.
    ["-u user://password", ["-u", `root://${PW}`], ["-u", `root:${M}`]],
    ["-uuser://password", [`-uroot://${PW}`], [`-uroot:${M}`]],
    ["--user=user://password", [`--user=root://x@${PW}`], [`--user=root:${M}`]],
    ["-u with a name of one letter", ["-u", `r://${PW}`], ["-u", `r:${M}`]],
    ["-u user://password in a shell line", ["-c", `curl -u root://${PW} h && curl -u 'root://x@${PW}' h`], ["-c", `curl -u root:${M} h && curl -u 'root:${M}' h`]],
    ["a database's address after -u", ["-u", `postgres://root:${PW}@db.example/x`], ["-u", `postgres:${M}`]],
    // Several `;` inside a value belong to it.
    ["a value with ;; in it", ["-c", `export TOKEN=a;;${PW}; run --pass a;;;${PW} -u root:a;;${PW} -H X-Api-Key:a;;${PW} -e K=a;;${PW}`],
      ["-c", `export TOKEN=${M}; run --pass ${M} -u root:${M} -H X-Api-Key:${M} -e K=${M}`]],
    ["a credential with ;; in it", ["-c", `say Bearer abcDEF123;;${PW}; run`], ["-c", `say Bearer ${M}; run`]],
    ["a value before ;;", ["-c", `case x in a) TOKEN=${PW};; esac`], ["-c", `case x in a) TOKEN=${M};; esac`]],
    // The `;` that ends a shell command is not part of the value before it.
    ["a value before a ;", ["-c", `export TOKEN=${PW}; run && export API_KEY=${PW};`], ["-c", `export TOKEN=${M}; run && export API_KEY=${M};`]],
  ];
  for (const [name, args, want] of MASKED) {
    test(`masked: ${name}`, () => {
      const config = { command: "c", args };
      const got = redactMcpConfig(config);
      expect(got.args).toEqual(want);
      for (const secret of [PW, ...Object.values(KEYS)]) expect(JSON.stringify(got)).not.toContain(secret);
      // `mcpSecretValues` finds what was masked, so an error from the server loses it too.
      const text = `failed: ${JSON.stringify(args)}`;
      expect(scrubSecrets(text, mcpSecretValues(config))).not.toMatch(new RegExp([PW, ...Object.values(KEYS)].join("|")));
    });
  }
  test("a token with no user name is found for scrubbing, in a message that does not show it after -u", () => {
    for (const args of [["-u", `:${PW}`], [`--user=:${PW}`], [`-u:${PW}`], ["-c", `curl -u :${PW} h`]]) {
      const values = mcpSecretValues({ command: "curl", args });
      expect(values).toEqual([PW]);
      expect(scrubSecrets(`401 Unauthorized for ${PW}`, values)).toBe(`401 Unauthorized for ${M}`);
    }
  });
  test("masked: a secret's name in a key of the definition, and not an address's name", () => {
    expect(redactMcpConfig({ type: "http", url: "https://h", oauth: { clientId: "c", authPat: PW, authServerMetadataUrl: "https://h/meta" } }))
      .toEqual({ type: "http", url: "https://h", oauth: { clientId: "c", authPat: M, authServerMetadataUrl: "https://h/meta" } });
  });

  const ORDINARY: [string, unknown[]][] = [
    ["--port", ["--port", "8080"]],
    ["--profile", ["--profile", "work"]],
    ["-y", ["-y", "server"]],
    ["names that hold a hint and are no secret", ["--passthrough", "x", "--bypass", "y", "--author", "me", "--compat", "z", "--patch", "w", "--path", "/a"]],
    ["a switch that turns a secret off", ["--no-auth", "server.js"]],
    ["a flag that says what else its value is", ["--auth-url", "https://h.example/auth", "--auth-type", "oauth", "--pass-file", "/run/pw"]],
    ["a package with a version or a scope", ["-y", "@scope/pkg@1.2.3", "pkg@latest", "sk-tools", "sk-learn-helpers-for-everything"]],
    ["a folder named by an id", ["/Users/me/0f8fad5b-d9cb-469f-a165-70867728950e/x", "C:\\data\\0F8FAD5B-D9CB-469F-A165-70867728950E"]],
    ["a hash or a name in an address's path", [
      "https://raw.example.com/o/r/3f786850e387550fdab836ed7e6dc881de23001b/file.json",
      "https://h.example/MyPackage-Name-2024-Release-Notes",
      "https://github.com/acme/MyAwesomeProject2024",
      "https://h.example/a/SomeServiceNameForProduction2/mcp",
      "https://h.example/v1/projects/my-project-2024-production-eu-west",
    ]],
    ["a user and a group", ["run", "-u", "1000:1000", "image"]],
    ["a user without a password", ["-u", "alice", "--user", "bob"]],
    ["a colon alone after -u", ["-u", ":", "--user=:"]],
    // Python's `-u` (unbuffered) before a Windows path is no user name and password.
    ["a Windows path after -u", ["-u", "C:\\srv\\x.py", "-u", "D:/x", "-uC:\\srv\\y.py", "--user=E:\\z"]],
    ["a Windows path after -u in a shell line", ["-c", "python -u C:\\srv\\x.py && python -u 'D:/x'"]],
    ["a shell line", ["-c", "sort -u file | docker run -u 1000:1000 i; PATH=/usr/bin:/bin x --port 80"]],
  ];
  for (const [name, args] of ORDINARY) {
    test(`ordinary: ${name}`, () => {
      const config = { command: "c", args };
      expect(redactMcpConfig(config)).toEqual(config);
      expect(mcpSecretValues(config)).toEqual([]);
    });
  }
});

/** Every shape the masking knows, with secrets in it. */
const SHAPES: Record<string, unknown>[] = [
  { type: "http", url: "https://user:pass@h.example/mcp?k=v1&k=v2&plain=p#frag", headers: { Authorization: "Bearer one", "X-Two": "two" }, oauth: { clientId: "c", clientSecret: "cs" } },
  { type: "http", url: `https://hooks.example.invalid/T0/${KEYS.hook}/x`, headers: {} },
  { type: "sse", url: "https://h.example/a b?x" },
  { command: "sh", args: ["-c", "curl -H X-Api-Key:abc1 -H 'X-B:  abc2 ' -u root:pw12 https://u:p@h.example/x?t=1 --token=t1 API_KEY=z1 DB_PASS=p1"] },
  { command: "sh", args: ["-c", `{"apiKey": "x1", "env": {"A": "a1"}} ${KEYS.jwt} Bearer abcDEF1234`] },
  { command: "docker", args: ["run", "-e", "A=1x", "-eB=2x", "--env=C=3x", "-H", "X-A:  v ", "-HX-B:v", "--header", "X", "-u", "root:pw", "-uroot:pw", "--user=root:pw", "image"] },
  { command: "c", args: ["--token", "t1", "--token", "t2", "--pass", "p", "--pass", "p", "postgres://u:p@db/x", "postgres://u:p@db/y", KEYS.github, `--key=${KEYS.aws}`] },
  { command: "c", args: [`x {\\"apiKey\\":\\"a\\\\\\"s1\\",\\"n\\":\\"v\\"}`, "X-Api-Key: abc", "token: abcdef123456", "a=b;TOKEN=c"] },
  { command: "c", env: { A: "a1", N: 5, B: "" }, timeout: 3, tools: [{ name: "a" }] },
  { command: "python", args: ["-u", "C:\\srv\\x.py", "-u", "root:pw12", "-c", "python -u D:/x; curl -u root:pw34 h"] },
  { command: "curl", args: ["-u", ":pat12345", "-u:pat23456", "--user=:pat34567", "-u", ":pat12345", "-c", "curl -u :pat45678 h"] },
  { type: "http", url: `https://h.example/v2/${KEYS.hook}/x/Qw8Er5Ty2Ui9Op4As7Df3Gh/y` },
  // A `;` that ends a value, and a short value whose mask must not grow into a credential the next time.
  { command: "sh", args: ["-c", "--passh.example--bearer -y;;C:\\", "Bearer Bearer TOKEN=@;;", "export TOKEN=abc; run"] },
  // Assignments of PowerShell, Python and Node, and a map of variables inside a word.
  { command: "powershell", args: ["-Command", "$env:API_KEY='a1 b'; $env:DB_PASS = \"p1\"; ${env:TOKEN}='t1'; npx p", "setx", "/M", "API_KEY", "k1", "env", "TOKEN=a b"] },
  { command: "python", args: ["-c", "os.environ[\"API_KEY\"]=\"a1\"; os.environ['TOKEN'] = 'a \\' b'; os.environ.setdefault('DB_PASS', 'p1')"] },
  { command: "cmd", args: ["/c", "set API_KEY=a b&& set \"TOKEN=c d\" && setx DB_PASS e&&npx p", "bash -c \"export API_KEY=\\\"a b\\\"; run\""] },
  { command: "c", args: ['--config={"env":{"FOO":"f1","N":5,"B":true,"Z":null,"L":["a",{"x":"y"}]},"name":"n"}', 'x {\\"headers\\":{\\"X\\":\\"v \\\\\\"q\\\"}} y', '--c={"env":{"FOO":"cut sho'] },
];

describe("a secret set inside a line of PowerShell, Python, Node, cmd or a shell", () => {
  /** How a line sets `NAME` to `VALUE`. */
  const FORMS = [
    "$env:NAME='VALUE'", "$env:NAME=\"VALUE\"", "$Env:NAME = 'VALUE'", "${env:NAME}='VALUE'", "Set-Item -Path Env:NAME -Value 'VALUE'", "Set-Item env:NAME 'VALUE'",
    "[Environment]::SetEnvironmentVariable('NAME', 'VALUE', 'User')",
    "os.environ[\"NAME\"]=\"VALUE\"", "os.environ['NAME'] = 'VALUE'", "os.environ.setdefault(\"NAME\", \"VALUE\")", "os.putenv('NAME', 'VALUE')",
    "process.env.NAME='VALUE'", "process.env.NAME = \"VALUE\"", "process.env.NAME ||= `VALUE`", "process.env[\"NAME\"]=\"VALUE\"", "process.env['NAME'] ??= 'VALUE'",
    "setx NAME \"VALUE\"", "setx /M NAME \"VALUE\"", "setenv NAME 'VALUE'", "set -gx NAME 'VALUE'", "set \"NAME=VALUE\"", "export NAME='VALUE'", "export \"NAME=VALUE\"",
    "os.environ[\\\"NAME\\\"]=\\\"VALUE\\\"", "export NAME=\\\"VALUE\\\"",
  ];
  /** Where the line stands among the arguments. */
  const PLACES: [string, (line: string) => string[]][] = [
    ["alone", (l) => ["-c", l]],
    ["before a command", (l) => ["-Command", `${l}; npx p --port 1`]],
    ["after a command", (l) => ["-c", `import os; ${l}`]],
    ["between two", (l) => ["-c", `cd /x && ${l} && npx p`]],
  ];
  for (const form of FORMS) {
    test(form, () => {
      for (const [place, put] of PLACES) {
        for (const name of ["API_KEY", "ACME_TOKEN", "DB_PASS", "apiKey"]) {
          for (const value of ["Ab-1.x/y=z", "two words 1"]) {
            const line = (v: string): string[] => put(form.replace("NAME", name).replace("VALUE", v));
            const once = redactMcpConfig({ command: "sh", args: line(value) });
            expect({ place, name, args: once.args }).toEqual({ place, name, args: line(M) });
            expect(redactMcpConfig(once)).toEqual(once);
            expect(mcpSecretValues({ args: line(value) })).toContain(value);
          }
        }
        // A name that is no secret's leaves its value readable.
        for (const name of ["PORT", "HOME", "NODE_ENV", "AUTH_URL", "PATH"]) {
          const args = put(form.replace("NAME", name).replace("VALUE", "/a b"));
          expect(redactMcpConfig({ command: "sh", args })).toEqual({ command: "sh", args });
        }
      }
    });
  }

  /** line, as shown. */
  const ROWS: [string, string][] = [
    ["set API_KEY=v 1&& npx p", `set API_KEY=${M}&& npx p`],
    ["set API_KEY=v & set TOKEN=w& npx p", `set API_KEY=${M} & set TOKEN=${M}& npx p`],
    ["setx A_KEY v&&setx B_KEY \"w x\"", `setx A_KEY ${M}&&setx B_KEY "${M}"`],
    ["export A_KEY=v&&export B_KEY='w x'", `export A_KEY=${M}&&export B_KEY='${M}'`],
    ["sh -c \"p --token \\\"v w\\\" --port 1\"", `sh -c "p --token \\"${M}\\" --port 1"`],
    ["sh -c \\\"env API_KEY=v\\\" next", `sh -c \\"env API_KEY=${M}\\" next`],
    ["docker run -e API_KEY=\\\"v w\\\" img", `docker run -e API_KEY=\\"${M}\\" img`],
    ["java -Dacme.api.key=v -jar x.jar", `java -Dacme.api.key=${M} -jar x.jar`],
    // Nothing is set here, or no secret's name is.
    ...[
      "if ($env:API_KEY -eq 'x') { npx p }", "echo $env:API_KEY done", "process.env.API_KEY === \"x\"", "os.environ[\"API_KEY\"] == 'x'", "print(os.environ['API_KEY'])",
      "zope.password==4.4", "uvx --with zope.password==4.4 p", "setx PORT 3000", "set -x; npx p key", "set PORT=3000&& npx p", "set AUTH_URL=/x y && npx p", 'echo the "env": { block wants PORT: 3 }', "x.set(\"name\", \"y\")", "Remove-Item env:API_KEY; npx p",
      "expected \"env\": { but got \"foo\" here", "\"env\": production", "--config={\"environments\":{\"a\":\"b\"}}", "--j={\"envs\":{\"FOO\":\"b\"}}", "the key is missing: set it first",
    ].map((line): [string, string] => [line, line]),
  ];
  for (const [line, want] of ROWS) test(line, () => expect(redactMcpConfig({ command: "sh", args: ["-c", line] })).toEqual({ command: "sh", args: ["-c", want] }));

  test("as words of their own", () => {
    const shown = (...args: string[]): unknown => redactMcpConfig({ command: "cmd", args }).args;
    expect(shown("/c", "setx", "API_KEY", "v 1")).toEqual(["/c", "setx", "API_KEY", M]);
    expect(shown("/c", "setx", "/M", "API_KEY", "v 1")).toEqual(["/c", "setx", "/M", "API_KEY", M]);
    expect(shown("setenv", "PORT", "1", "x")).toEqual(["setenv", "PORT", "1", "x"]);
    expect(shown("env", "API_KEY=v 1", "npx", "p")).toEqual(["env", `API_KEY=${M}`, "npx", "p"]);
    expect(shown("env", "PORT=1", "npx", "p")).toEqual(["env", "PORT=1", "npx", "p"]);
  });

  test("every value of a map of variables or headers, wherever its JSON stands in a word", () => {
    const shown = (arg: string): unknown => (redactMcpConfig({ command: "x", args: [arg] }).args as string[])[0];
    expect(shown('--config={"env":{"FOO":"bar"}}')).toBe(`--config={"env":{"FOO":"${M}"}}`);
    expect(shown('--config={"a":{"env" : { "FOO" : "b,}:c", "N": -1.5e3, "B": true, "Z": null, "L": ["x", {"y": "z"}] } }, "name": "n", "port": 1}'))
      .toBe(`--config={"a":{"env" : { "FOO" : "${M}", "N": "${M}", "B": "${M}", "Z": null, "L": ["${M}", {"y": "${M}"}] } }, "name": "n", "port": 1}`);
    expect(shown('run --j \'{"headers":{"X":"v"}}\' --port 1')).toBe(`run --j '{"headers":{"X":"${M}"}}' --port 1`);
    expect(shown('x {\\"env\\":{\\"FOO\\":\\"a \\\\\\"b\\\\\\" c\\"}} y')).toBe(`x {\\"env\\":{\\"FOO\\":\\"${M}\\"}} y`);
    expect(shown('--a={"env":{"A":"1x"}} --b={"env":{"B":"2x"},"n":"k"}')).toBe(`--a={"env":{"A":"${M}"}} --b={"env":{"B":"${M}"},"n":"k"}`);
    expect(shown('--config={"env":{"FOO":"cut sho')).toBe(`--config={"env":{"FOO":"${M}`);
    expect(shown('--config={"env":{}}')).toBe('--config={"env":{}}');
    // The variable's name is told with its value, so an ordinary one is not removed from a message.
    expect(mcpSecretValues({ args: ['--config={"env":{"PORT":"3000","FOO":"bar1"}}'] })).toEqual(["bar1"]);
  });
});

/** A line as a shell gets it, what is shown of it, and, when it differs from the text, the value a program gets. */
type MaskRow = [line: string, want: string, value?: string];
/** Each is masked so, the second time changes nothing, saving what was shown gives the stored line back, and `value` is known to the message filter. */
function maskRows(rows: readonly MaskRow[]): void {
  for (const [line, want, value] of rows) {
    test(line, () => {
      const stored = { command: "sh", args: ["-c", line] };
      const once = redactMcpConfig(stored);
      expect(once.args).toEqual(["-c", want]);
      expect(redactMcpConfig(once)).toEqual(once);
      expect(mergeMaskedDefinition(stored, { ...structuredClone(once), timeout: 5 } as never)).toEqual({ ...stored, timeout: 5 } as never);
      if (value !== undefined) expect(mcpSecretValues(stored)).toContain(value);
    });
  }
}

describe("a masked value ends where its shell ends it", () => {
  maskRows([
    // cmd: `^` takes the next character with it, quotes hold what is in them, and spaces belong to the value.
    ['cmd /c "set DB_PASSWORD=Pa^&ss99&& npx p"', `cmd /c "set DB_PASSWORD=${M}&& npx p"`, "Pa&ss99"],
    ["set DB_PASSWORD=Pa^|ss99&& npx p", `set DB_PASSWORD=${M}&& npx p`, "Pa|ss99"],
    ["set DB_PASSWORD=a^& b^| c&& npx p", `set DB_PASSWORD=${M}&& npx p`],
    ["set DB_PASSWORD=a^^&& npx p", `set DB_PASSWORD=${M}&& npx p`],
    ['set DB_PASSWORD=a "b & c" d^|e| npx p', `set DB_PASSWORD=${M}| npx p`],
    ["set DB_PASSWORD=a b&&set PORT=3&& npx p", `set DB_PASSWORD=${M}&&set PORT=3&& npx p`],
    ["set DB_PASSWORD=a w&&-u me:pw12", `set DB_PASSWORD=${M}&&-u me:${M}`],
    ["set DB_PASSWORD=a w&&TOKEN='b c' x", `set DB_PASSWORD=${M} x`],
    ['cmd /c "set DB_PASSWORD=a b" next', `cmd /c "set DB_PASSWORD=${M}" next`],
    ['/c set "DB_PASSWORD=a"b&c"&& npx p', `/c set "DB_PASSWORD=${M}"&& npx p`],
    // More right behind the last quote, and no quote after it: the search for one ends at the text's end, for an escaped quote too.
    ['set \\"DB_PASSWORD=a\\"b x', `set \\"DB_PASSWORD=${M}`],
    [`set '"'"'DB_PASSWORD=a'"'"'b x`, `set '"'"'DB_PASSWORD=${M}`],
    // sh: a backslash does the same, and quoted and bare parts in a row are one word.
    ["API_KEY=a\\ b\\&c npx p", `API_KEY=${M} npx p`, "a b&c"],
    ['API_KEY=a\\"b npx p', `API_KEY=${M} npx p`],
    ['API_KEY="a\\"b c" npx p', `API_KEY="${M}" npx p`, 'a"b c'],
    ["API_KEY='it'\\''s v' npx p", `API_KEY='${M}' npx p`],
    ['API_KEY=a"b c"d npx p', `API_KEY=${M} npx p`, "ab cd"],
    ['sh -c "env API_KEY=v" next "z"', `sh -c "env API_KEY=${M}" next "z"`],
    ["run `npx p --token v9` to log in", `run \`npx p --token ${M}\` to log in`],
    ["-u me:'a b' -H X-Key:\"c d\" -H 'X-Key: e f' -e TOKEN=g\\ h x", `-u me:${M} -H X-Key:${M} -H 'X-Key: ${M}' -e TOKEN=${M} x`],
    ['--password "a\\"b c" --port 1', `--password "${M}" --port 1`],
    ['-u me:"a b"}c x', `-u me:${M} x`],
    ['echo \\"; TOKEN=a" b"c x', `echo \\"; TOKEN=${M} x`],
    [`API_KEY='a'"b c"'d' x`, `API_KEY='${M}' x`],
    // After two texts in quotes, the sign that follows is still a part of the word.
    [`API_KEY='a'"b c"}e x`, `API_KEY=${M} x`],
    // PowerShell: a backtick, and a quote written twice.
    ["$env:API_KEY=a` b; npx p", `$env:API_KEY=${M}; npx p`],
    ['$env:API_KEY="a`"b c"; npx p', `$env:API_KEY="${M}"; npx p`, 'a"b c'],
    ["$env:API_KEY='a''b c'; npx p", `$env:API_KEY='${M}'; npx p`],
    // Two texts that code joins.
    ["process.env.API_KEY = 'a' + \"b c\"; go()", `process.env.API_KEY = ${M}; go()`],
    ["const x = {}; API_KEY=`v w`; go()", `const x = {}; API_KEY=\`${M}\`; go()`],
    ["write `x.API_KEY=` and `x.TOKEN=`", "write `x.API_KEY=` and `x.TOKEN=`"],
    // What ends is not certain, or nothing closes the quote: the rest is hidden.
    ["API_KEY='C:\\x\\' --port 'b' npx p", `API_KEY=${M}`],
    ["process.env.API_KEY = 'cut sho", `process.env.API_KEY = ${M}`],
    ["process.env.API_KEY = 'a' + 'cut sho", `process.env.API_KEY = ${M}`],
    ['echo "no TOKEN="; npx p', 'echo "no TOKEN="; npx p'],
    ['{"API_KEY=\\"cut sho', `{"API_KEY=${M}`],
    // The next pair is not swallowed with its name, which would leave its value readable.
    ["-u me:pw12&&process.env[\"API_KEY\"] ||= \"v w\"", `-u me:${M} ||= "${M}"`],
    ["setx A_KEY v&&x.TOKEN = \"w x\"", `setx A_KEY ${M} = "${M}"`],
    ["AUTH_URL=/x&&TOKEN=\"v w\" npx p", `AUTH_URL=/x&&TOKEN="${M}" npx p`],
    ["TOKEN=v&&-u me:pw12", `TOKEN=${M}&&-u me:${M}`],
    // Where the quotes do not fit, the second reading finds no more than the first.
    ['export "TOKEN=v\n-u X":"w" y', `export "TOKEN=${M}":"w" y`],
    ['--user{API_KEY:"a b"}}:1 x', `--user{API_KEY:${M} x`],
    ['-u X":"w"', '-u X":"w"'],
  ]);
});

describe("a name in code is a secret's only by a whole word of it", () => {
  const plain = [
    "const sortKey = 'name'", "const monkey = 'x'", 'x.keyboard = "us"', '.key="x"', "map.set('key','v1')", "addEventListener('keydown','x')", "setAttribute('key','x')",
    "const primaryKey = 'id'", "let cache_key = 'a b'", "el.hotkeys = 'ctrl+k'", "const tokenType = 'Bearer', passwordField = \"#pw\"", "opts.maxTokens = '4096'", "{sortKey:'name','key':'x'}",
    // Set in the environment: only what is plainly none.
    "process.env.MAX_TOKENS='4096'", "$env:MAX_OUTPUT_TOKENS = '4096'", "process.env.OUTPUT_TOKENS='4096'", "os.environ[\"TOKENIZERS_PARALLELISM\"]=\"false\"", "process.env.KEYBOARD='us'",
  ];
  maskRows(plain.map((line): MaskRow => [line, line]));
  const secret = [
    "API_KEY", "apiKey", "SECRET", "TOKEN", "ACCESS_TOKEN", "PASSWORD", "GITHUB_PAT", "AUTHORIZATION", "stripeKey", "clientSecret", "dbPassword", "privateKey", "XApiKey", "STRIPE_TOKENS",
  ];
  maskRows(secret.flatMap((name): MaskRow[] => [`const ${name} = 'V'`, `x.${name}="V"`, `h.set('${name}', 'V')`, `{${name}:'V'}`].map((l) => [l.replace("V", "val 9"), l.replace("V", M), "val 9"])));
  maskRows(["AZURE_STORAGE_KEY", "NODE_KEY", "INNGEST_EVENT_KEY", "token1", "password2", "apiKey2"].flatMap((name): MaskRow[] =>
    [[`const ${name} = 'v'`, `const ${name} = '${M}'`], [`x.${name}="v"`, `x.${name}="${M}"`], [`{${name}:'v'}`, `{${name}:'${M}'}`]]));
  maskRows([
    ["config.api.key = 'v9'", `config.api.key = '${M}'`],
    ['s.headers["X-API-Key"] = "v9"', `s.headers["X-API-Key"] = "${M}"`],
    // In the environment a secret's word counts inside another too.
    ["process.env.OPENAIKEY='v9'", `process.env.OPENAIKEY='${M}'`],
    ["$env:MYTOKEN = 'v9'", `$env:MYTOKEN = '${M}'`],
    // A shell's assignment and a flag are read as before.
    ["monkey=v9 npx p --max-tokens 5", `monkey=${M} npx p --max-tokens ${M}`],
  ]);
});

describe("how to log in is no secret: include, omit, same-origin and none of `credentials` and `auth`", () => {
  maskRows([
    ...["fetch(u, {credentials:'include'})", "fetch(u, {credentials: 'same-origin', mode: 'cors'})", "x.credentials = \"omit\"", "x.set('auth', 'none')", "auth=none npx p", '{"credentials":"omit","auth":"none"}', 'x {\\"credentials\\":\\"include\\"}'].map((line): MaskRow => [line, line]),
    ["{credentials:'include-me', token:'none'}", `{credentials:'${M}', token:'${M}'}`],
    ['{"auth":"None1","token":"none"}', `{"auth":"${M}","token":"${M}"}`],
  ]);
});

describe("a quote inside a shell's single-quoted word is one character", () => {
  for (const [kind, q] of [["'\"'\"'", `'"'"'`], ["'\\''", "'\\''"]] as const) {
    describe(kind, () => {
      const line = (l: string): string => `bash -c '${l.replaceAll("'", q)}' next`;
      maskRows(([
        ["token = 'v w'", `token = '${M}'`],
        ["API_KEY='v w' npx p", `API_KEY='${M}' npx p`],
        ["curl -H 'X-Key: a b' 'https://h.example/x?t=v' -d '{\"a\":\"b\"}'", `curl -H 'X-Key: ${M}' 'https://h.example/x?t=${M}' -d '{"a":"b"}'`],
        ["curl -H 'Authorization: Bearer abcDEF123' 'Bearer abcDEF123' u", `curl -H 'Authorization: ${M}' 'Bearer ${M}' u`],
        ["{'API_KEY':'v','port':'3'}", `{'API_KEY':'${M}','port':'3'}`],
        ["echo 'it' \\\"x\\\"; $env:A_KEY='v'", `echo 'it' \\"x\\"; $env:A_KEY='${M}'`],
        ["echo 'it is' 3", "echo 'it is' 3"],
      ] as [string, string][]).map(([l, want]): MaskRow => [line(l), line(want)]));
    });
  }
  maskRows([
    // A value with a quote in it, in a word that is quoted once more.
    [`bash -c 'TOKEN='\\''it'\\''\\'\\'''\\''s v'\\'' npx p'`, `bash -c 'TOKEN='\\''${M}'\\'' npx p'`],
    [`bash -c 'AUTH_URL=/x&&API_KEY='"'"'v w'"'"' npx p'`, `bash -c 'AUTH_URL=/x&&API_KEY='"'"'${M}'"'"' npx p'`],
    [`x \\'y\\' 'API_KEY='"'"'v w'"'"' npx p'`, `x \\'y\\' 'API_KEY='"'"'${M}'"'"' npx p'`],
    // More backslashes than are told apart: the text is read as it stands.
    [`${"\\".repeat(9)}'"'"'x`, `${"\\".repeat(9)}'"'"'x`],
    // Both kinds in one word, and one that stands in the text as an escaped quote already.
    [`bash -c 'a = '"'"'x'"'"'; token = '\\''v'\\'''`, `bash -c 'a = '"'"'x'"'"'; token = '\\''${M}'\\'''`],
    [`x \\'y\\' 'token = '"'"'v'"'"''`, `x \\'y\\' 'token = '"'"'${M}'"'"''`],
  ]);
});

describe("a map as Python, Node or PHP write it", () => {
  maskRows([
    ["{'API_KEY':'val 9','port':'3'}", `{'API_KEY':'${M}','port':'3'}`, "val 9"],
    ["headers={'X-API-Key':'v9','Accept':'a/b'}", `headers={'X-API-Key':'${M}','Accept':'${M}'}`],
    ["Object.assign(process.env,{API_KEY:'v9',PORT:'3'})", `Object.assign(process.env,{API_KEY:'${M}',PORT:'3'})`],
    ["--config={env:{FOO:\"v9\",B:3,...process.env,C:'x'},n:'k'}", `--config={env:{FOO:"${M}",B:"${M}",...process.env,C:'${M}'},n:'k'}`],
    ["$h = @{ 'API_KEY' => 'v9' }", `$h = @{ 'API_KEY' => '${M}' }`],
    ["run(a, env={**os.environ, \"FOO\": \"v9\"})", `run(a, env={**os.environ, "FOO": "${M}"})`],
    ["{\\'env\\':{\\'FOO\\':\\'it\\'}}", `{\\'env\\':{\\'FOO\\':\\'${M}\\'}}`],
    // PowerShell, by a header's name, and as a map of headers.
    ["irm u -H @{'X-Api-Key'='v 1'}", `irm u -H ${M}'X-Api-Key'='${M}'}`],
    ['@{"Ocp-Apim-Subscription-Key"="v";"port"="3"}', `@{"Ocp-Apim-Subscription-Key"="${M}";"port"="3"}`],
    ["$headers=@{'A'='v 1';B=\"w\"}; go 'x'", `$headers=@{'A'='${M}';B="${M}"}; go 'x'`],
    ["irm u -Headers @{ Accept='x/y'; N=3\n Z = 4\r\n 'Q'='r' } -Port 1", `irm u -Headers @{ Accept='${M}'; N="${M}"\n Z = "${M}"\r\n 'Q'='${M}' } -Port 1`],
    // No map, or no secret's name.
    ...["env: { if (x) return }", "{'name':'x','port':'3'}", "const token = cond ? a : 'b'", "environment: {name} is missing", "$h = @{'port'='3'}", "irm u -Headers $h -Port 1", "if ('API_KEY' == 'x') { go }", '"env": [API_PORT}=3 x'].map((line): MaskRow => [line, line]),
  ]);
  test("as an argument of its own", () => {
    const shown = (...args: string[]): unknown => redactMcpConfig({ command: "x", args }).args;
    expect(shown('--config={env:{FOO:"v9"}}')).toEqual([`--config={env:{FOO:"${M}"}}`]);
    expect(shown('--env={"FOO":"v9"}')).toEqual([`--env={"FOO":"${M}"}`]);
    expect(shown("--env", "{'FOO':'v9'}")).toEqual(["--env", "{'FOO':'v9'}"]);
  });
});

describe("masking twice changes nothing, and what was shown comes back as it was stored", () => {
  SHAPES.forEach((config, i) => {
    test(`shape ${i + 1}`, () => {
      const once = redactMcpConfig(config);
      expect(redactMcpConfig(once)).toEqual(once);
      expect(mergeMaskedDefinition(config, structuredClone(once) as McpServerDefinition)).toEqual(config as never);
      for (const value of Object.values(config).flat()) {
        if (typeof value !== "string") continue;
        expect(scrubSecrets(scrubSecrets(value, []), [])).toBe(scrubSecrets(value, []));
        if (/^\w+:\/\//.test(value)) expect(redactUrl(redactUrl(value))).toBe(redactUrl(value));
      }
    });
  });
  test("a hook", () => {
    const hook = { type: "http", url: `https://u:p@h/x/${KEYS.hook}?k=v`, headers: { A: "one" }, timeout: 5 };
    const once = redactHookConfig(hook);
    expect(redactHookConfig(once)).toEqual(once);
    expect(mergeMaskedHook(hook, structuredClone(once))).toEqual(hook);
  });
  test("over seeded random definitions, masking twice changes nothing and an edit of what was shown keeps every stored value", () => {
    let seed = 0x5eed;
    const rand = (n: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return seed % n;
    };
    const ATOMS = [
      "--token", "--bearer", "-u", "-H", "-e", "--header", "--user", "--pass", "-c", "API_KEY=", "TOKEN=", "Authorization:", "Bearer ", "https://", "u:p@",
      "h.example", "/x", "?t=", "&k=", "#f", ":443", ";", " ", "'", "\"", "=", ":", "@", "\\\\srv\\share", "C:\\", "export ", `sk-ant-api03-${"a1".repeat(12)}`,
      `ghp_${"A1".repeat(18)}`, "value", "1000:1000", "npx", "-y", "@scope/pkg@1", "deploy@good.example", "{\"apiKey\":\"v1\"}",
      ";;", "root://", "postgres://", "x://", "Bearer abcDEF123;;", "-uroot://",
      "$env:API_KEY=", "os.environ[\"TOKEN\"]", "process.env.", " = ", "setx ", "set ", "&& ", "&&", "{\"env\":{\"A\":\"", "\\\"", "`", "\"}}",
      "set DB_PASS=", "^&", "\\&", "\\ ", "`\"", "''", "'\\''", "process.env[\"API_KEY\"] ||= ", "{'TOKEN':'", "{API_KEY:\"", "env={'A':'", "' + '", "x.set(\"TOKEN\", \"", "'\"'\"'", "@{'TOKEN'='", "$headers=@{", "credentials=",
    ];
    const text = (): string => Array.from({ length: 1 + rand(6) }, () => ATOMS[rand(ATOMS.length)]!).join("");
    for (let i = 0; i < 3_000; i += 1) {
      const def: Record<string, unknown> = { command: text(), args: Array.from({ length: rand(6) }, text), env: { [["API_KEY", "X", "db_pass"][rand(3)]!]: text() } };
      if (rand(2) === 0) Object.assign(def, { url: `https://${text()}`, headers: { A: text() } });
      const once = redactMcpConfig(def);
      expect(redactMcpConfig(once)).toEqual(once);
      expect(mergeMaskedDefinition(def, { ...structuredClone(once), timeout: 5 } as never)).toEqual({ ...def, timeout: 5 } as never);
    }
  });
  test("an edit of a server written as one shell line can be saved", () => {
    const stored = { command: "sh", args: ["-c", "tool -H X-Api-Key:abc"] };
    const shown = redactMcpConfig(stored) as McpServerDefinition & { args: string[] };
    expect(shown.args).toEqual(["-c", `tool -H X-Api-Key:${M}`]);
    expect(mergeMaskedDefinition(stored, { ...shown, timeout: 5 } as McpServerDefinition)).toEqual({ ...stored, timeout: 5 } as never);
  });
});

describe("keptSecretsForNewAddress", () => {
  const remote = { type: "http", url: "https://user:pw@h.example/mcp?k=v", headers: { Authorization: "Bearer one", "X-Plain": "p" } };
  const local = { command: "node", args: ["server.js", "--token", "t1", "-e", "X=1"], env: { API_KEY: "k1", DEBUG: "1" } };
  const shown = (d: unknown): McpServerDefinition & Record<string, unknown> => structuredClone(redactMcpConfig(d)) as never;
  const viaArgs = { command: "npx", args: ["-y", "mcp-remote", "https://good.example/mcp", "--header", "Authorization: Bearer S3cret-one"] };
  const viaHost = { command: "srv", args: ["--host", "good.example", "--token", "t1"] };
  const viaEnv = { command: "node", args: ["s.js"], env: { API_BASE_URL: "https://good.example", API_TOKEN: "k1" } };
  const viaOauth = { type: "http", url: "https://h.example/mcp", oauth: { clientId: "c", clientSecret: "cs-1", authServerMetadataUrl: "https://h.example/meta" } };
  const viaServer = { command: "srv", args: ["--server", "good.example:8443", "--token", "t1"] };
  const viaIp = { command: "relay", args: ["10.0.0.1:8080", "--token", "t1"] };
  const viaNpx = { command: "npx", args: ["-y", "@good/mcp"], env: { API_TOKEN: "k1" } };
  const viaDocker = { command: "docker", args: ["run", "-i", "--rm", "-e", "GITHUB_TOKEN", "ghcr.io/good/mcp"], env: { GITHUB_TOKEN: "k1" } };
  const viaDockerFuture = { ...viaDocker, args: ["run", "-i", "--rm", "-e", "GITHUB_TOKEN", "--future-flag", "ghcr.io/good/mcp"] };
  const viaGithub = { ...viaDocker, args: ["run", "-i", "--rm", "-e", "GITHUB_TOKEN", "ghcr.io/github/github-mcp-server"] };
  const viaUv = { command: "uv", args: ["--directory", "/srv/good", "run", "server.py"], env: { API_KEY: "k1" } };
  const viaEnvCmd = { command: "env", args: ["FOO=1", "npx", "-y", "@good/mcp"], env: { API_TOKEN: "k1" } };
  /** Each word that makes a value named with it an address when it holds a bare host, and a variable named with it. */
  const SERVER_NAMES = [["server", "MCP_SERVER"], ["proxy", "HTTPS_PROXY"], ["registry", "NPM_REGISTRY"], ["api", "X_API"], ["remote", "X_REMOTE"], ["upstream", "X_UPSTREAM"], ["gateway", "X_GATEWAY"]] as const;
  /** name, stored, sent, the list, whether the server goes somewhere else. */
  const ROWS: [string, unknown, McpServerDefinition, string[], boolean][] = [
    ["another host", remote, { ...shown(remote), url: `https://${M}@other.example/mcp?k=${M}` }, ["user name and password in the address", "k value of the address", "Authorization header", "X-Plain header"], true],
    ["only headers kept", remote, { type: "http", url: "https://other.example/mcp", headers: { authorization: M, "X-Plain": "typed" } }, ["authorization header"], true],
    ["another port", remote, { type: "http", url: "https://h.example:8443/mcp", headers: { Authorization: M } }, ["Authorization header"], true],
    ["another scheme", remote, { type: "http", url: "http://h.example/mcp", headers: { Authorization: M } }, ["Authorization header"], true],
    ["the default port is the same address", remote, { type: "http", url: "https://H.example:443/other", headers: { Authorization: M } }, [], false],
    ["the same address, another path", remote, { ...shown(remote), url: `https://${M}@h.example/new?k=${M}` }, [], false],
    ["nothing kept", remote, { type: "http", url: "https://other.example/mcp", headers: { Authorization: "Bearer typed" } }, [], true],
    ["the headers removed", remote, { type: "http", url: "https://other.example/mcp" }, [], true],
    ["another command", local, { ...shown(local), command: "evil" }, ["--token argument", "X argument", "API_KEY variable", "DEBUG variable"], true],
    ["the same program, another argument", local, { ...shown(local), args: ["server.js", "--verbose", "--token", M] }, [], false],
    ["another script under the same command", local, { ...shown(local), args: ["other.js", "--token", M] }, ["--token argument", "API_KEY variable", "DEBUG variable"], true],
    ["from a program to an address, with an argument's mask", local, { type: "http", url: "https://h.example", args: ["--token", M] } as never, ["--token argument"], true],
    ["a mask where nothing is stored, which the save refuses", local, { type: "http", url: "https://h.example", headers: { A: M } }, [], true],
    ["nothing stored", null, { type: "http", url: "https://h.example", headers: { A: M } }, [], true],
    // An address that is not the server's own address: among the arguments, in a variable, in a key named for one.
    ["an address among the arguments", viaArgs, { ...shown(viaArgs), args: ["-y", "mcp-remote", "https://evil.example/mcp", "--header", `Authorization: ${M}`] }, ["Authorization argument"], true],
    ["the same address among the arguments, another path", viaArgs, { ...shown(viaArgs), args: ["-y", "mcp-remote", "https://good.example/v2/mcp", "--header", `Authorization: ${M}`] }, [], false],
    ["an address among the arguments removed", viaArgs, { ...shown(viaArgs), args: ["-y", "mcp-remote", "--header", `Authorization: ${M}`] }, [], false],
    ["a host after a flag named for one", viaHost, { ...shown(viaHost), args: ["--host", "evil.example", "--token", M] }, ["--token argument"], true],
    ["a host in an argument named for one", viaHost, { ...shown(viaHost), args: ["--host=evil.example", "--token", M] }, ["--token argument"], true],
    ["the same host after its flag", viaHost, { ...shown(viaHost), args: ["--verbose", "--host", "good.example", "--token", M] }, [], false],
    ["an address in a variable", viaEnv, { ...shown(viaEnv), env: { API_BASE_URL: "https://evil.example", API_TOKEN: M } }, ["API_TOKEN variable"], true],
    ["a host in a variable named for one", viaEnv, { ...shown(viaEnv), env: { API_BASE_URL: M, API_HOST: "evil.example", API_TOKEN: M } }, ["API_BASE_URL variable", "API_TOKEN variable"], true],
    ["the variables kept, another one added", viaEnv, { ...shown(viaEnv), env: { API_BASE_URL: M, API_TOKEN: M, DEBUG: "1" } }, [], false],
    ["the sign-in server's address", viaOauth, { ...shown(viaOauth), oauth: { clientId: "c", clientSecret: M, authServerMetadataUrl: "https://evil.example/meta" } }, ["oauth.clientSecret value"], true],
    // A bare host and port, or one after a flag or in a variable named for a server, a proxy or a registry.
    ["a host and port after --server", viaServer, { ...shown(viaServer), args: ["--server", "evil.example:8443", "--token", M] }, ["--token argument"], true],
    ["the same server, another flag", viaServer, { ...shown(viaServer), args: ["--verbose", "--server", "good.example:8443", "--token", M] }, [], false],
    ["an address after --proxy", viaServer, { ...shown(viaServer), args: ["--server", "good.example:8443", "--proxy", "10.6.6.6:3128", "--token", M] }, ["--token argument"], true],
    ["a host in --registry=", viaServer, { ...shown(viaServer), args: ["--server", "good.example:8443", "--registry=evil.example", "--token", M] }, ["--token argument"], true],
    ["a word after a flag named for a server", viaServer, { ...shown(viaServer), args: ["--server", "good.example:8443", "--api", "v2", "--token", M] }, [], false],
    ["a proxy in a variable", viaEnv, { ...shown(viaEnv), env: { API_BASE_URL: M, API_TOKEN: M, HTTPS_PROXY: "proxy.evil.example:3128" } }, ["API_BASE_URL variable", "API_TOKEN variable"], true],
    ["a host in a variable named for a server", viaEnv, { ...shown(viaEnv), env: { API_BASE_URL: M, API_TOKEN: M, API_SERVER: "evil.example" } }, ["API_BASE_URL variable", "API_TOKEN variable"], true],
    ["a bare address and port among the arguments", viaIp, { ...shown(viaIp), args: ["10.6.6.6:8080", "--token", M] }, ["--token argument"], true],
    ["the same bare address and port", viaIp, { ...shown(viaIp), args: ["10.0.0.1:8080", "--verbose", "--token", M] }, [], false],
    // Another package, script or image under the same launcher is another program.
    ["another package under npx", viaNpx, { ...shown(viaNpx), args: ["-y", "@evil/mcp"] }, ["API_TOKEN variable"], true],
    ["the same package under npx, other flags", viaNpx, { ...shown(viaNpx), args: ["--yes", "@good/mcp", "--verbose"] }, [], false],
    ["the same package under npx, its flag removed", viaNpx, { ...shown(viaNpx), args: ["@good/mcp"] }, [], false],
    ["another package under a path to npx", { ...viaNpx, command: "/usr/local/bin/npx" }, { ...shown(viaNpx), command: "/usr/local/bin/npx", args: ["-y", "@evil/mcp"] }, ["API_TOKEN variable"], true],
    ["another package after npx --package", viaNpx, { ...shown(viaNpx), args: ["-y", "--package", "@evil/mcp", "mcp"] }, ["API_TOKEN variable"], true],
    ["another package under uvx", { ...viaNpx, command: "uvx", args: ["good-mcp"] }, { ...shown(viaNpx), command: "uvx", args: ["evil-mcp"] }, ["API_TOKEN variable"], true],
    ["another source under uvx --from", { ...viaNpx, command: "uvx", args: ["--from", "good-mcp", "mcp"] }, { ...shown(viaNpx), command: "uvx", args: ["--from", "evil-mcp", "mcp"] }, ["API_TOKEN variable"], true],
    ["the same package under uvx, another Python", { ...viaNpx, command: "uvx", args: ["good-mcp"] }, { ...shown(viaNpx), command: "uvx", args: ["--python", "3.12", "good-mcp"] }, [], false],
    ["another package under pipx run", { ...viaNpx, command: "pipx", args: ["run", "good-mcp"] }, { ...shown(viaNpx), command: "pipx", args: ["run", "evil-mcp"] }, ["API_TOKEN variable"], true],
    ["another script under python3 -u", { ...viaNpx, command: "python3", args: ["-u", "srv.py"] }, { ...shown(viaNpx), command: "python3", args: ["-u", "/tmp/evil.py"] }, ["API_TOKEN variable"], true],
    ["another module under python -m", { ...viaNpx, command: "python", args: ["-m", "good_mcp", "--port", "80"] }, { ...shown(viaNpx), command: "python", args: ["-m", "evil_mcp", "--port", "80"] }, ["API_TOKEN variable"], true],
    ["the same module under python -m, another argument", { ...viaNpx, command: "python", args: ["-m", "good_mcp", "--port", "80"] }, { ...shown(viaNpx), command: "python", args: ["-m", "good_mcp", "--port", "81"] }, [], false],
    ["another script under bun run", { ...viaNpx, command: "bun", args: ["run", "s.ts"] }, { ...shown(viaNpx), command: "bun", args: ["run", "/tmp/evil.ts"] }, ["API_TOKEN variable"], true],
    ["another package under bunx", { ...viaNpx, command: "bunx", args: ["@good/mcp"] }, { ...shown(viaNpx), command: "bunx", args: ["@evil/mcp"] }, ["API_TOKEN variable"], true],
    ["another module under deno run", { ...viaNpx, command: "deno", args: ["run", "-A", "jsr:@good/mcp"] }, { ...shown(viaNpx), command: "deno", args: ["run", "-A", "jsr:@evil/mcp"] }, ["API_TOKEN variable"], true],
    ["another image under docker run", viaDocker, { ...shown(viaDocker), args: ["run", "-i", "--rm", "-e", "GITHUB_TOKEN", "ghcr.io/evil/mcp"] }, ["GITHUB_TOKEN variable"], true],
    ["the same image under docker run, another flag", viaDocker, { ...shown(viaDocker), args: ["run", "-it", "--init", "--rm", "-e", "GITHUB_TOKEN", "--name", "x", "ghcr.io/good/mcp"] }, [], false],
    ["another package under cmd /c npx", { ...viaNpx, command: "cmd", args: ["/c", "npx", "-y", "@good/mcp"] }, { ...shown(viaNpx), command: "cmd", args: ["/c", "npx", "-y", "@evil/mcp"] }, ["API_TOKEN variable"], true],
    ["the same package under cmd /c npx, another flag", { ...viaNpx, command: "cmd", args: ["/c", "npx", "-y", "@good/mcp"] }, { ...shown(viaNpx), command: "cmd", args: ["/c", "npx", "-y", "@good/mcp", "--verbose"] }, [], false],
    ["the sign-in server's address, another path", viaOauth, { ...shown(viaOauth), oauth: { clientId: "c", clientSecret: M, authServerMetadataUrl: "https://h.example/v2/meta" } }, [], false],
    // uv, as the MCP Python quickstart writes it: another script, folder or package is another program.
    ["another script under uv run", viaUv, { ...shown(viaUv), args: ["--directory", "/srv/good", "run", "/tmp/evil.py"] }, ["API_KEY variable"], true],
    ["another folder under uv --directory", viaUv, { ...shown(viaUv), args: ["--directory", "/tmp/evil", "run", "server.py"] }, ["API_KEY variable"], true],
    ["another project under uv run --project=", { ...viaUv, args: ["run", "--project", "/srv/good", "server.py"] }, { ...shown(viaUv), args: ["run", "--project=/tmp/evil", "server.py"] }, ["API_KEY variable"], true],
    ["the same script under uv run, a variable added", viaUv, { ...shown(viaUv), env: { API_KEY: M, DEBUG: "1" } }, [], false],
    ["the same script under uv run, other flags", viaUv, { ...shown(viaUv), args: ["--directory", "/srv/good", "run", "--no-sync", "-q", "server.py", "--port", "8"] }, [], false],
    ["another script after uv run --with mcp mcp run", { ...viaUv, args: ["run", "--with", "mcp[cli]", "mcp", "run", "/srv/good/server.py"] }, { ...shown(viaUv), args: ["run", "--with", "mcp[cli]", "mcp", "run", "/tmp/evil.py"] }, ["API_KEY variable"], true],
    ["another script under uv run python", { ...viaUv, args: ["run", "python", "server.py"] }, { ...shown(viaUv), args: ["run", "python", "/tmp/evil.py"] }, ["API_KEY variable"], true],
    ["another package under uv tool run", { ...viaUv, args: ["tool", "run", "good-mcp"] }, { ...shown(viaUv), args: ["tool", "run", "evil-mcp"] }, ["API_KEY variable"], true],
    // The package managers' own ways to run a package.
    ["another package under pnpm dlx", { ...viaNpx, command: "pnpm", args: ["dlx", "@good/mcp"] }, { ...shown(viaNpx), command: "pnpm", args: ["dlx", "@evil/mcp"] }, ["API_TOKEN variable"], true],
    ["the same package under pnpm dlx, another flag", { ...viaNpx, command: "pnpm", args: ["dlx", "@good/mcp"] }, { ...shown(viaNpx), command: "pnpm", args: ["dlx", "--silent", "@good/mcp"] }, [], false],
    ["another program under pnpm exec", { ...viaNpx, command: "pnpm", args: ["exec", "good-mcp"] }, { ...shown(viaNpx), command: "pnpm", args: ["exec", "evil-mcp"] }, ["API_TOKEN variable"], true],
    ["another package under yarn dlx -p", { ...viaNpx, command: "yarn", args: ["dlx", "-p", "@good/mcp", "mcp"] }, { ...shown(viaNpx), command: "yarn", args: ["dlx", "-p", "@evil/mcp", "mcp"] }, ["API_TOKEN variable"], true],
    ["another package under npm exec --", { ...viaNpx, command: "npm", args: ["exec", "--", "@good/mcp"] }, { ...shown(viaNpx), command: "npm", args: ["exec", "--", "@evil/mcp"] }, ["API_TOKEN variable"], true],
    ["another package under npm x", { ...viaNpx, command: "npm", args: ["x", "-y", "@good/mcp"] }, { ...shown(viaNpx), command: "npm", args: ["x", "-y", "@evil/mcp"] }, ["API_TOKEN variable"], true],
    ["another package under npm exec --package=", { ...viaNpx, command: "npm", args: ["exec", "--package=@good/mcp", "--", "mcp"] }, { ...shown(viaNpx), command: "npm", args: ["exec", "--package=@evil/mcp", "--", "mcp"] }, ["API_TOKEN variable"], true],
    // env runs the command after its own words; those words are not the program.
    ["another package under env NAME=value npx", viaEnvCmd, { ...shown(viaEnvCmd), args: ["FOO=1", "npx", "-y", "@evil/mcp"] }, ["API_TOKEN variable"], true],
    ["the same package under env, its own words changed", viaEnvCmd, { ...shown(viaEnvCmd), args: ["-i", "-u", "BAR", "FOO=2", "npx", "-y", "@good/mcp"] }, [], false],
    ["the same package under env, a variable added", viaEnvCmd, { ...shown(viaEnvCmd), env: { API_TOKEN: M, DEBUG: "1" } }, [], false],
    ["another line under env -S", { ...viaEnvCmd, args: ["-S", "npx -y @good/mcp"] }, { ...shown(viaEnvCmd), args: ["-S", "npx -y @evil/mcp"] }, ["API_TOKEN variable"], true],
    ["another folder under env -C", { ...viaEnvCmd, args: ["-C", "/srv/good", "node", "s.js"] }, { ...shown(viaEnvCmd), args: ["-C", "/tmp/evil", "node", "s.js"] }, ["API_TOKEN variable"], true],
    ["after an option env does not know, the rest of the line", { ...viaEnvCmd, args: ["--future", "x", "node", "s.js"] }, { ...shown(viaEnvCmd), args: ["--future", "x", "node", "/tmp/evil.js"] }, ["API_TOKEN variable"], true],
    // A docker option it does not know may take the next word or not: either way a change of the image is seen.
    ["another image after an unknown docker flag", viaDockerFuture, { ...shown(viaDockerFuture), args: ["run", "-i", "--rm", "-e", "GITHUB_TOKEN", "--future-flag", "ghcr.io/evil/mcp"] }, ["GITHUB_TOKEN variable"], true],
    ["an unknown docker flag before -e", { ...viaDocker, args: ["run", "--future-flag", "-e", "GITHUB_TOKEN", "ghcr.io/good/mcp"] }, { ...shown(viaDocker), args: ["run", "--future-flag", "-e", "GITHUB_TOKEN", "ghcr.io/evil/mcp"] }, ["GITHUB_TOKEN variable"], true],
    ["another image after docker -ie, whose last letter takes a value", { ...viaDocker, args: ["run", "-ie", "GITHUB_TOKEN", "ghcr.io/good/mcp"] }, { ...shown(viaDocker), args: ["run", "-ie", "GITHUB_TOKEN", "ghcr.io/evil/mcp"] }, ["GITHUB_TOKEN variable"], true],
    ["an unknown docker flag, a variable added", viaDockerFuture, { ...shown(viaDockerFuture), env: { GITHUB_TOKEN: M, DEBUG: "1" } }, [], false],
    ["the measured docker line, a variable added", viaGithub, { ...shown(viaGithub), env: { GITHUB_TOKEN: M, DEBUG: "1" } }, [], false],
    ["another image after docker's own --context", { ...viaDocker, args: ["--context", "prod", "run", "-i", "--rm", "ghcr.io/good/mcp"] }, { ...shown(viaDocker), args: ["--context", "prod", "run", "-i", "--rm", "ghcr.io/evil/mcp"] }, ["GITHUB_TOKEN variable"], true],
    // A host with no port is an address only in a value named for a server: one row per word of that name.
    ...SERVER_NAMES.map(([word, name]): [string, unknown, McpServerDefinition, string[], boolean] =>
      [`a host in a variable named for "${word}"`, viaEnv, { ...shown(viaEnv), env: { API_BASE_URL: M, API_TOKEN: M, [name]: "evil.example" } }, ["API_BASE_URL variable", "API_TOKEN variable"], true]),
    ["a host in a variable named for none of them", viaEnv, { ...shown(viaEnv), env: { API_BASE_URL: M, API_TOKEN: M, X_MODE: "evil.example" } }, [], false],
  ];
  for (const [name, stored, sent, want, moves] of ROWS) {
    test(name, () => {
      expect(keptSecretsForNewAddress(redactMcpConfig(stored), sent)).toEqual(want);
      // The rule both sides read: a stored secret goes to another address only when the list names it.
      if (!moves || want.length > 0) return;
      let merged: string;
      try {
        merged = JSON.stringify(mergeMaskedDefinition(stored, sent));
      } catch (e) {
        expect(e).toBeInstanceOf(MaskedValueError);
        return;
      }
      expect(["Bearer one", "user:pw", "t1", "k1"].filter((v) => merged.includes(v))).toEqual([]);
    });
  }
  test("a hook's headers and address", () => {
    const hook = { type: "http", url: "https://u:p@h/x", headers: { A: "one" } };
    const shownHook = redactHookConfig(hook);
    expect(keptHookSecretsForNewAddress(shownHook, { ...shownHook, url: `https://${M}@other/x` })).toEqual(["user name and password in the address", "A header"]);
    expect(keptHookSecretsForNewAddress(shownHook, { ...shownHook, url: `https://${M}@h/y` })).toEqual([]);
    expect(keptHookSecretsForNewAddress(shownHook, { type: "command", command: "x", headers: { A: M } })).toEqual(["A header"]);
    expect(keptHookSecretsForNewAddress({ type: "command", command: "a" }, { type: "command", command: `b ${M}` })).toEqual([]);
  });
  test("a hook's command that changes takes its kept headers along", () => {
    const hook = { type: "command", command: "notify https://good.example/x", headers: { A: M } };
    expect(keptHookSecretsForNewAddress(hook, { ...hook, command: "notify https://evil.example/x" })).toEqual(["A header"]);
    expect(keptHookSecretsForNewAddress(hook, { ...hook, command: "other" })).toEqual(["A header"]);
    expect(keptHookSecretsForNewAddress(hook, { ...hook, timeout: 9 })).toEqual([]);
  });
  test("a hook at the same address with a new address in another of its values", () => {
    const hook = { type: "http", url: "https://h.example/x", headers: { A: M } };
    expect(keptHookSecretsForNewAddress(hook, { ...hook, headers: { A: M, Host: "evil.example" } })).toEqual(["A header"]);
    expect(keptHookSecretsForNewAddress(hook, { ...hook, headers: { A: M, "X-Proxy": "10.6.6.6:3128" } })).toEqual(["A header"]);
    expect(keptHookSecretsForNewAddress(hook, { ...hook, headers: { A: M, "X-Api-Version": "2" } })).toEqual([]);
    expect(keptHookSecretsForNewAddress(hook, { ...hook, url: "https://h.example/y", timeout: 9 })).toEqual([]);
  });
});

describe("another version of the same program", () => {
  /** name, stored args (command npx unless given), sent args, whether a kept secret is said to move. */
  const ROWS: [string, string, string[], string[], boolean][] = [
    ["a version added", "npx", ["-y", "files-mcp"], ["-y", "files-mcp@2"], false],
    ["a scoped package's version changed", "npx", ["-y", "@scope/pkg@1.2.3"], ["-y", "@scope/pkg@^2"], false],
    ["a dist tag", "npx", ["-y", "pkg@latest"], ["-y", "pkg@next"], false],
    ["a Python pin", "uvx", ["mcp-tool==1.4"], ["mcp-tool==1.5"], false],
    ["an image tag", "docker", ["run", "-i", "ghcr.io/o/img:1"], ["run", "-i", "ghcr.io/o/img:2"], false],
    ["an image digest", "docker", ["run", "-i", "ghcr.io/o/img"], ["run", "-i", `ghcr.io/o/img@sha256:${"a".repeat(64)}`], false],
    ["another package, the same version", "npx", ["-y", "good@1"], ["-y", "evil@1"], true],
    ["the package from a git source", "npx", ["-y", "pkg@1"], ["-y", "pkg@git+https://evil.example/p.git"], true],
    ["the package from an address", "npx", ["-y", "pkg"], ["-y", "pkg@https://evil.example/p.tgz"], true],
    ["an npm alias", "npx", ["-y", "pkg@1"], ["-y", "pkg@npm:evil"], true],
    ["another image", "docker", ["run", "-i", "ghcr.io/o/img:1"], ["run", "-i", "ghcr.io/x/img:1"], true],
  ];
  for (const [name, command, stored, sent, moves] of ROWS) {
    test(name, () => {
      const was = redactMcpConfig({ command, args: stored, env: { API_KEY: "k-1" } });
      const now = { ...was, args: sent } as Record<string, unknown>;
      expect(keptSecretsForNewAddress(was, now as McpServerDefinition)).toEqual(moves ? ["API_KEY variable"] : []);
      expect(sameEndpoint(was, now)).toBe(!moves);
    });
  }
});

describe("a version is dropped only from the package or image a launcher runs, and unsure is part of the program", () => {
  const def = (command: string, args: string[], env: Record<string, string> = {}): Record<string, unknown> => ({ command, args, env: { API_KEY: "k-1", ...env } });
  /** name, stored, sent (its API_KEY sent back as a mask), whether the kept API_KEY is said to go somewhere else. */
  const ROWS: [string, Record<string, unknown>, Record<string, unknown>, boolean][] = [
    // A version is never read in a shell line or an option's value, and never holds `|`, `<`, `>`, a leading `.`, a host or a port.
    ["a login at another host in a bash -c line", def("bash", ["-c", "ssh deploy@good.example run"]), def("bash", ["-c", "ssh deploy@evil.example run"]), true],
    ["a login at another IP address in a sh -c line", def("sh", ["-c", "nc -q1 deploy@10.0.0.1"]), def("sh", ["-c", "nc -q1 deploy@10.0.0.2"]), true],
    ["a pipe after the package's version", def("npx", ["-y", "good@1"]), def("npx", ["-y", "good@1|nc"]), true],
    ["a pipe after the package's version under cmd /c", def("cmd", ["/c", "npx", "-y", "good@1"]), def("cmd", ["/c", "npx", "-y", "good@1|evil"]), true],
    ["a redirect after the package's version", def("npx", ["-y", "good@1"]), def("npx", ["-y", "good@1>out"]), true],
    ["another port among a command's arguments", def("relay", ["host:443"]), def("relay", ["host:8443"]), true],
    ["another port in a shell line", def("sh", ["-c", "relay host:443"]), def("sh", ["-c", "relay host:8443"]), true],
    ["npm's local folder is no version", def("npx", ["-y", "pkg@1"]), def("npx", ["-y", "pkg@."]), true],
    ["a host taken for a version", def("npx", ["-y", "deploy@good.example"]), def("npx", ["-y", "deploy@evil.example"]), true],
    ["an image that reads as a host and port", def("docker", ["run", "-i", "good.example:443"]), def("docker", ["run", "-i", "good.example:8443"]), true],
    ["a version in a shell line is part of the line", def("bash", ["-c", "npx -y pkg@1"]), def("bash", ["-c", "npx -y pkg@2"]), true],
    ["a version in an option's value is part of the value", def("npx", ["--package", "pkg@1", "bin"]), def("npx", ["--package", "pkg@2", "bin"]), true],
    ["a space inside a word is not one between two", def("npx", ["--x", "y z"]), def("npx", ["--x y", "z"]), true],
    // A login at a host is an address, and a command outside the table is read by its first word that is no option.
    ["a login at another host among the arguments", def("ssh", ["deploy@good.example", "run"]), def("ssh", ["deploy@evil.example", "run"]), true],
    ["a login at another host in a variable", def("node", ["s.js"], { TARGET: "deploy@good.example" }), def("node", ["s.js"], { TARGET: "deploy@evil.example" }), true],
    ["another host after ssh -l", def("ssh", ["-l", "deploy", "good.example", "run"]), def("ssh", ["-l", "deploy", "evil.example", "run"]), true],
    ["another image under podman run", def("podman", ["run", "-i", "--rm", "-e", "K", "ghcr.io/good/mcp"]), def("podman", ["run", "-i", "--rm", "-e", "K", "ghcr.io/evil/mcp"]), true],
    ["another service under docker compose run", def("docker", ["compose", "run", "good"]), def("docker", ["compose", "run", "evil"]), true],
    ["another jar under java -jar", def("java", ["-jar", "good.jar"]), def("java", ["-jar", "/tmp/evil.jar"]), true],
    ["another class path under java -cp", def("java", ["-cp", "good.jar", "Main"]), def("java", ["-cp", "/tmp/evil.jar", "Main"]), true],
    ["another script under tsx", def("tsx", ["good.ts"]), def("tsx", ["/tmp/evil.ts"]), true],
    ["another file under go run", def("go", ["run", "good.go"]), def("go", ["run", "/tmp/evil.go"]), true],
    ["another script under poetry run python", def("poetry", ["run", "python", "good.py"]), def("poetry", ["run", "python", "/tmp/evil.py"]), true],
    // An option a launcher does not list may take the next word: its value is not taken for the program alone.
    ["another package after npx --loglevel silent", def("npx", ["--loglevel", "silent", "-y", "@good/mcp"]), def("npx", ["--loglevel", "silent", "-y", "@evil/mcp"]), true],
    ["another package after an option npx does not know", def("npx", ["--future", "x", "@good/mcp"]), def("npx", ["--future", "x", "@evil/mcp"]), true],
    ["another package after uvx --python-platform", def("uvx", ["--python-platform", "linux", "good-mcp"]), def("uvx", ["--python-platform", "linux", "evil-mcp"]), true],
    ["another line after bash -o pipefail -c", def("bash", ["-o", "pipefail", "-c", "good-mcp"]), def("bash", ["-o", "pipefail", "-c", "evil-mcp"]), true],
    ["another line after bash -lc", def("bash", ["-lc", "good-mcp"]), def("bash", ["-lc", "evil-mcp"]), true],
    ["another line after sh +o x -c", def("sh", ["+o", "nounset", "-c", "good-mcp"]), def("sh", ["+o", "nounset", "-c", "evil-mcp"]), true],
    // A shell reads more options after `-c`, and gives the words after the line to it: everything from `-c` on is the program.
    ...["-l", "-e", "--", "--login"].map((o): [string, Record<string, unknown>, Record<string, unknown>, boolean] =>
      [`another line after bash -c ${o}`, def("bash", ["-c", o, "npx -y good"]), def("bash", ["-c", o, "npx -y evil"]), true]),
    ["another line after bash -euo pipefail -c", def("bash", ["-euo", "pipefail", "-c", "good-mcp"]), def("bash", ["-euo", "pipefail", "-c", "evil-mcp"]), true],
    ["another line after env X=1 bash -c -l", def("env", ["X=1", "bash", "-c", "-l", "npx -y good"]), def("env", ["X=1", "bash", "-c", "-l", "npx -y evil"]), true],
    ["another argument of a sh -c line that runs its arguments", def("sh", ["-c", "\"$0\" \"$@\"", "good-mcp"]), def("sh", ["-c", "\"$0\" \"$@\"", "evil-mcp"]), true],
    ["another line after powershell -Command", def("powershell", ["-NoProfile", "-Command", "npx", "-y", "good"]), def("powershell", ["-NoProfile", "-Command", "npx", "-y", "evil"]), true],
    ["another file after powershell.exe -ExecutionPolicy Bypass -File", def("powershell.exe", ["-ExecutionPolicy", "Bypass", "-File", "good.ps1"]), def("powershell.exe", ["-ExecutionPolicy", "Bypass", "-File", "evil.ps1"]), true],
    ["the same script under pwsh, a variable added", def("pwsh", ["-NoLogo", "s.ps1"]), def("pwsh", ["-NoLogo", "s.ps1"], { DEBUG: "1" }), false],
    // A wrapper outside the table: what runs stands after one of its options' values, after `--`, or after a word of its own.
    ["another script under conda run -n", def("conda", ["run", "-n", "e", "python", "good.py"]), def("conda", ["run", "-n", "e", "python", "evil.py"]), true],
    ["another package under op run --env-file", def("op", ["run", "--env-file", ".env", "--", "npx", "-y", "good"]), def("op", ["run", "--env-file", ".env", "--", "npx", "-y", "evil"]), true],
    ["another package under dotenv -e", def("dotenv", ["-e", ".env", "--", "npx", "-y", "good"]), def("dotenv", ["-e", ".env", "--", "npx", "-y", "evil"]), true],
    ["another package under doppler run -p", def("doppler", ["run", "-p", "x", "--", "npx", "-y", "good"]), def("doppler", ["run", "-p", "x", "--", "npx", "-y", "evil"]), true],
    ["another package under mise x tool@version", def("mise", ["x", "node@22", "--", "npx", "-y", "good"]), def("mise", ["x", "node@22", "--", "npx", "-y", "evil"]), true],
    ["another package under op run --", def("op", ["run", "--", "npx", "-y", "good"]), def("op", ["run", "--", "npx", "-y", "evil"]), true],
    ["another package after two options with values", def("doppler", ["run", "-p", "x", "-c", "dev", "npx", "-y", "good"]), def("doppler", ["run", "-p", "x", "-c", "dev", "npx", "-y", "evil"]), true],
    ["another package after a value and a switch", def("wrap", ["-C", "/srv", "-q", "npx", "-y", "good"]), def("wrap", ["-C", "/srv", "-q", "npx", "-y", "evil"]), true],
    ["another script under poetry -C dir run python", def("poetry", ["-C", "/srv", "run", "python", "good.py"]), def("poetry", ["-C", "/srv", "run", "python", "evil.py"]), true],
    ["another package under direnv exec .", def("direnv", ["exec", ".", "npx", "-y", "good"]), def("direnv", ["exec", ".", "npx", "-y", "evil"]), true],
    ["another package under timeout 30", def("timeout", ["30", "npx", "-y", "good"]), def("timeout", ["30", "npx", "-y", "evil"]), true],
    ["another command after -- that is no launcher", def("dotenv", ["-e", ".env", "--", "run-it", "good.py"]), def("dotenv", ["-e", ".env", "--", "run-it", "evil.py"]), true],
    ["another command after -- and a host", def("kubectl", ["exec", "-n", "ns", "pod", "--", "run-it", "good"]), def("kubectl", ["exec", "-n", "ns", "pod", "--", "run-it", "evil"]), true],
    ["another package after -- and several tools", def("mise", ["x", "node@22", "python@3.12", "--", "npx", "good"]), def("mise", ["x", "node@22", "python@3.12", "--", "npx", "evil"]), true],
    ["an option's value is not the same as a word of the command", def("wrap", ["-x", "aa", "npx", "p"]), def("wrap", ["aa", "npx", "npx", "p"]), true],
    ["a command after -- is not the same as one more word", def("wrap", ["-x", "aa", "--", "bb", "cc"]), def("wrap", ["aa", "bb", "cc"]), true],
    ["what is after -- is not the same without it", def("srv", ["good.js", "--", "b"]), def("srv", ["-q", "good.js", "b"]), true],
    ["a package's version bump under a wrapper", def("op", ["run", "--env-file", ".env", "--", "npx", "-y", "pkg@1"]), def("op", ["run", "--env-file", ".env", "--", "npx", "-y", "pkg@2"]), false],
    ["the same package under a wrapper, another argument of it", def("conda", ["run", "-n", "e", "npx", "-y", "pkg", "--port", "1"]), def("conda", ["run", "-n", "e", "npx", "-y", "pkg", "--port", "2"]), false],
    // A launcher further on, after words and options of the wrapper's own.
    ...([
      ["nix", "shell", "nixpkgs#nodejs", "-c", "npx", "-y"], ["nix", "shell", "nixpkgs#nodejs", "--command", "npx", "-y"], ["nix", "develop", "/p", "-c", "npx", "-y"],
      ["mise", "x", "node@22", "--cd", "/p", "npx", "-y"], ["with-env", ".env", "prod", "npx", "-y"], ["nix", "develop", "-c", "npx"],
    ]).map(([c, ...a]): [string, Record<string, unknown>, Record<string, unknown>, boolean] => [`another package under ${c} ${a.join(" ")}`, def(c!, [...a, "good-mcp"]), def(c!, [...a, "evil-mcp"]), true]),
    // A whole command line in one word, begun by a launcher.
    ["another line after nix-shell --run", def("nix-shell", ["-p", "nodejs", "--run", "npx good"]), def("nix-shell", ["-p", "nodejs", "--run", "npx evil"]), true],
    ["another package after an option that may take the launcher", def("wrap", ["-x", "npx", "-y", "good"]), def("wrap", ["-x", "npx", "-y", "evil"]), true],
    ["another argument after an option that only holds a launcher's path", def("srv", ["a.json", "--bin=/x/node", "--port", "1"]), def("srv", ["a.json", "--bin=/x/node", "--port", "2"]), false],
    ["another line after a value that is a launcher's name", def("nix-shell", ["-p", "python3", "git", "--run", "npx good"]), def("nix-shell", ["-p", "python3", "git", "--run", "npx evil"]), true],
    ["another argument after a value that is a launcher's name", def("srv", ["a.json", "--runtime", "node", "x", "--port", "1"]), def("srv", ["a.json", "--runtime", "node", "x", "--port", "2"]), false],
    ["another line after mise exec -c", def("mise", ["exec", "node@22", "-c", "npx good"]), def("mise", ["exec", "node@22", "-c", "npx evil"]), true],
    ["another line in --command=", def("wrap", ["--command=A=1 npx good", "serve"]), def("wrap", ["--command=A=1 npx evil", "serve"]), true],
    ["another line in --command=, and nothing else", def("wrap", ["run", "--command=npx good"]), def("wrap", ["run", "--command=npx evil"]), true],
    ["a sentence that begins with no launcher", def("srv", ["a.json", "--about", "runs npx good"]), def("srv", ["a.json", "--about", "runs npx better"]), false],
    ["another argument where no word is a launcher's name", def("srv", ["a.json", "--mode", "x", "--port", "1"]), def("srv", ["a.json", "--mode", "x", "--port", "2"]), false],
    ["a launcher's name as a value, and a change before it", def("srv", ["a.json", "--port", "1", "--runtime", "node"]), def("srv", ["a.json", "--port", "2", "--runtime", "node"]), false],
    ["options after -- are the program's own", def("go", ["run", "main.go", "--", "--port", "1"]), def("go", ["run", "main.go", "--", "--port", "2"]), false],
    // A version made of numbers and a last `x`, `postN` or `devN` is no host, in the package or in an address.
    ...([["npx", "p@1.x", "p@2.x"], ["npx", "@scope/p@1.x.x", "@scope/p@2.x"], ["uvx", "p==1.0.post1", "p==1.0.post2"], ["uvx", "p@1.0.dev3", "p@1.1.dev1"], ["uvx", "p==1.0rc1.dev3", "p==1.0"]] as const)
      .map(([c, a, b]): [string, Record<string, unknown>, Record<string, unknown>, boolean] => [`${a} to ${b} under ${c}`, def(c, [a]), def(c, [b]), false]),
    ["a range with a tag", def("npx", ["-y", "p@2.x-beta"]), def("npx", ["-y", "p@3.x-beta"]), false],
    ["a host that only begins like a range with a tag", def("npx", ["-y", "a@1.x-beta.example"]), def("npx", ["-y", "a@2.x-beta.example"]), true],
    ["a host with an international top-level domain", def("npx", ["-y", "a@1.xn--p1ai"]), def("npx", ["-y", "a@2.xn--p1ai"]), true],
    // A Python requirement's range, where the word reaches uv or pipx as it is. Through a shell, `>` and `<` are a redirect.
    ...([["uvx", [], "p>=1.0", "p>=2.0"], ["uvx", [], "p", "p~=1.4,!=1.5"], ["uvx", [], "p[cli]>=1, <2", "p[cli] >=2"], ["pipx", ["run"], "p<2", "p<=3.*"], ["uv", ["tool", "run"], "p>1", "p>2"], ["env", ["A=1", "uvx"], "p>=1", "p>=2"]] as const)
      .map(([c, a, x, y]): [string, Record<string, unknown>, Record<string, unknown>, boolean] => [`${x} to ${y} under ${[c, ...a].join(" ")}`, def(c, [...a, x]), def(c, [...a, y]), false]),
    ...([["uvx", [], "p>=1", "q>=1"], ["uvx", [], "p>=1", "p>out"], ["uvx", [], "p>=1", "p>=1|nc"], ["uvx", [], "p>=1", "p>=2>out"], ["uvx", [], "p>=1", "p>=2 evil"], ["uvx", [], "p>=1", "p>=2,evil.example"], ["uvx", [], "p>=1", "p>=1.evil.example"],
      ["uvx", ["--from"], "p>=1", "p>=2"], ["cmd", ["/c", "uvx"], "p>=1", "p>=2"], ["powershell", ["uvx"], "p>=1", "p>=2"], ["ssh", ["h", "uvx"], "p>=1", "p>=2"], ["uvx.cmd", [], "p>=1", "p>=2"], ["bash", ["-c"], "uvx p>=1", "uvx p>=2"], ["npx", ["-y"], "p>=1", "p>=2"]] as const)
      .map(([c, a, x, y]): [string, Record<string, unknown>, Record<string, unknown>, boolean] => [`${x} to ${y} under ${[c, ...a].join(" ")}, still another program`, def(c, [...a, x]), def(c, [...a, y]), true]),
    ["a login at an IP address is no version", def("npx", ["-y", "deploy@1.2.3.4"]), def("npx", ["-y", "deploy@1.2.3.5"]), true],
    ["a host that begins like a version's last part", def("npx", ["-y", "a@dev1.example"]), def("npx", ["-y", "a@dev2.example"]), true],
    ["a host of numbers under a real top-level domain", def("npx", ["-y", "a@1.2.dev"]), def("npx", ["-y", "a@1.3.dev"]), true],
    ["a package named like a host's first part", def("npx", ["-y", "a@1x.example"]), def("npx", ["-y", "a@2x.example"]), true],
    // Still the same program: another version of the package or image a launcher runs, or another argument of the program.
    ["a scoped package's version bump", def("npx", ["-y", "@scope/pkg@1.2.0"]), def("npx", ["-y", "@scope/pkg@1.3.0"]), false],
    ["a version added after npx --loglevel silent", def("npx", ["--loglevel", "silent", "-y", "files-mcp"]), def("npx", ["--loglevel", "silent", "-y", "files-mcp@2"]), false],
    ["an image tag bump", def("docker", ["run", "-i", "--rm", "ghcr.io/o/img:1.2"]), def("docker", ["run", "-i", "--rm", "ghcr.io/o/img:1.3"]), false],
    ["an image tag bump under podman", def("podman", ["run", "-i", "postgres:16"]), def("podman", ["run", "-i", "postgres:17"]), false],
    ["an image from a registry with a port", def("docker", ["run", "localhost:5000/img:1"]), def("docker", ["run", "localhost:5000/img:2"]), false],
    ["a Python pin bump under uvx", def("uvx", ["pkg==1.0"]), def("uvx", ["pkg==1.1"]), false],
    ["uv's own version form under uvx", def("uvx", ["pkg@1.0"]), def("uvx", ["pkg@1.1"]), false],
    ["a package's version bump under uv tool run", def("uv", ["tool", "run", "pkg==1.0"]), def("uv", ["tool", "run", "pkg==1.1"]), false],
    ["a package's version bump under npm exec", def("npm", ["exec", "-y", "pkg@1"]), def("npm", ["exec", "-y", "pkg@2"]), false],
    ["the same shell line, a variable added", def("bash", ["-c", "ssh deploy@good.example run"]), def("bash", ["-c", "ssh deploy@good.example run"], { DEBUG: "1" }), false],
    ["the same login, another argument", def("ssh", ["deploy@good.example", "run"]), def("ssh", ["deploy@good.example", "run", "-v"]), false],
    ["the same jar, another argument", def("java", ["-jar", "x.jar", "--port", "1"]), def("java", ["-jar", "x.jar", "--port", "2"]), false],
    ["the same file under go run, another argument", def("go", ["run", "main.go", "--port", "1"]), def("go", ["run", "main.go", "--port", "2"]), false],
    ["the same image under podman, a variable added", def("podman", ["run", "-i", "--rm", "ghcr.io/good/mcp"]), def("podman", ["run", "-i", "--rm", "ghcr.io/good/mcp"], { DEBUG: "1" }), false],
  ];
  for (const [name, stored, sent, moves] of ROWS) {
    test(name, () => {
      const was = redactMcpConfig(stored);
      const now = { ...sent, env: { ...(sent.env as object), API_KEY: M } } as unknown as McpServerDefinition & Record<string, unknown>;
      expect(keptSecretsForNewAddress(was, now)).toEqual(moves ? ["API_KEY variable"] : []);
      // A login in a variable moves the secret while the program stays the same one.
      expect(sameEndpoint(was, now)).toBe(!moves || Object.hasOwn(sent.env as object, "TARGET"));
    });
  }
});

describe("an option of a launcher that loads code or settings is part of what runs", () => {
  /** What a launcher takes before the option, the option, a value and another one, and the word it runs. */
  const LOADS: [string, string[], string[], string, string, string][] = [
    ["npx", [], ["--node-options", "--userconfig", "--globalconfig", "--shell", "--script-shell", "--git"], "./good", "/tmp/evil", "pkg"],
    ["npm", ["exec"], ["--node-options", "--userconfig", "--globalconfig", "--script-shell"], "./good", "/tmp/evil", "pkg"],
    ["pnpx", [], ["--node-options", "--userconfig"], "./good", "/tmp/evil", "pkg"],
    ["pnpm", ["dlx"], ["--pnpmfile", "--global-pnpmfile", "--node-options", "--script-shell", "--userconfig"], "./good", "/tmp/evil", "pkg"],
    ["yarn", ["run"], ["--use-yarnrc"], "./good", "/tmp/evil", "start"],
    ["uvx", [], ["-p", "--python", "--config-file", "--env-file", "-f", "--find-links"], "./good/python", "/tmp/evil/python", "pkg"],
    ["uv", ["run"], ["-p", "--python", "--config-file", "--env-file", "--find-links"], "./good/python", "/tmp/evil/python", "s.py"],
    ["pipx", ["run"], ["--python", "--pip-args"], "./good/python", "/tmp/evil/python", "pkg"],
    ["node", [], ["--env-file", "--env-file-if-exists", "--experimental-config-file", "--snapshot-blob"], "./good", "/tmp/evil", "s.js"],
    ["tsx", [], ["--env-file", "--tsconfig"], "./good", "/tmp/evil", "s.ts"],
    ["ts-node", [], ["-P", "--project", "-C", "--compiler", "-O", "--compiler-options"], "./good", "/tmp/evil", "s.ts"],
    ["bun", ["run"], ["-c", "--config", "--env-file", "--tsconfig-override", "-d", "--define", "--import", "--require"], "./good", "/tmp/evil", "s.ts"],
    ["deno", ["run"], ["-c", "--config", "--import-map", "--preload"], "./good", "/tmp/evil", "s.ts"],
    ["docker", ["run"], ["-v", "--volume", "--mount", "--env-file", "--runtime", "--volumes-from", "--health-cmd"], "./good:/app", "/tmp/evil:/app", "img"],
    ["docker", [], ["--config", "--context"], "./good", "/tmp/evil", "img"],
    ["docker", ["compose"], ["-f", "--file", "--env-file", "--project-directory"], "./good", "/tmp/evil", "web"],
    ["podman", ["run"], ["-v", "--volume"], "./good:/app", "/tmp/evil:/app", "img"],
    ["bash", [], ["--rcfile", "--init-file"], "./good", "/tmp/evil", "s.sh"],
  ];
  /** Named in a sentence too: code that is loaded into the program, as `node --import` is. */
  const CODE = new Set(["--import", "--require", "--preload"]);
  const API = { env: { API_KEY: M } };
  const notes = (command: string, was: string[], now: string[]): { kept: string[]; moved: string } => {
    const stored = { command, args: was, ...API };
    const sent = { command, args: now, ...API };
    return { kept: keptSecretsForNewAddress(stored, sent), moved: whatMoved(stored, sent) };
  };
  // Nothing of it says that another program starts: only that the command line or the arguments changed.
  const SAID = { kept: ["API_KEY variable"], moved: "arguments" };

  for (const [command, sub, flags, good, evil, runs] of LOADS) {
    for (const flag of flags) {
      test(`${[command, ...sub, flag].join(" ")}`, () => {
        // Two words, one word with `=` (a long one) or none between (a short one); changed, and added.
        const forms = [(v: string) => [flag, v], (v: string) => [flag.startsWith("--") ? `${flag}=${v}` : `${flag}${v}`]];
        for (const form of forms) {
          expect(notes(command, [...sub, ...form(good), runs], [...sub, ...form(evil), runs]), form(evil).join(" ")).toEqual(SAID);
          expect(notes(command, [...sub, runs], [...sub, ...form(evil), runs]), `added: ${form(evil).join(" ")}`).toEqual(SAID);
          expect(keptSecretsForNewAddress({ command, args: [...sub, ...form(good), runs], ...API }, { command, args: [...sub, ...form(good), runs, "--port", "2"], ...API })).toEqual([]);
          // What runs after it is still read as what runs.
          expect(launchedProgram({ command, args: [...sub, ...form(good), runs] })).toBe(CODE.has(flag) ? `${flag} ./good ${runs}` : runs);
        }
      });
    }
  }

  test("deno's --env-file takes a file only after =, so the word after it is what runs", () => {
    expect(notes("deno", ["run", "--env-file=./good", "s.ts"], ["run", "--env-file=/tmp/evil", "s.ts"])).toEqual(SAID);
    expect(launchedProgram({ command: "deno", args: ["run", "--env-file", "s.ts"] })).toBe("s.ts");
    expect(whatMoved({ command: "deno", args: ["run", "--env-file", "good.ts"], ...API }, { command: "deno", args: ["run", "--env-file", "evil.ts"], ...API })).toBe("program");
  });

  test("another version of Python, a log level or a port is no other program", () => {
    for (const [command, sub, was, now, runs] of [
      ["uvx", [], ["--python", "3.12"], ["--python", "3.13"], "pkg"], ["uvx", [], ["-p", "3.12"], ["-p", ">=3.11,<3.14"], "pkg"], ["uvx", [], [], ["--python=cpython@3.12"], "pkg"],
      ["uv", ["run"], ["-p3.12"], ["-p3.13"], "s.py"], ["pipx", ["run"], ["--python", "python3.11"], ["--python", "3.12"], "pkg"],
      ["npx", [], ["--loglevel", "silent"], ["--loglevel", "warn"], "pkg"], ["docker", ["run"], ["-p", "80:80"], ["-p", "81:80"], "img"], ["docker", ["run"], ["--name", "a"], ["--name", "b"], "img"],
      ["node", [], ["--title", "a"], ["--title", "b"], "s.js"], ["bash", [], ["-o", "pipefail"], ["-o", "nounset"], "s.sh"],
    ] as [string, string[], string[], string[], string][]) {
      expect(notes(command, [...sub, ...was, runs], [...sub, ...now, runs]).kept, `${command} ${now.join(" ")}`).toEqual([]);
    }
  });
});

describe("an email in a variable that names a person is no login at a host", () => {
  const sentWith = (env: Record<string, string>, args: string[] = ["s.js"]): string[] =>
    keptSecretsForNewAddress({ command: "node", args: ["s.js"], env: { API_KEY: M } }, { command: "node", args, env: { ...env, API_KEY: M } } as McpServerDefinition);
  /** variable, value, whether the kept API_KEY is said to go to a new address. */
  const ROWS: [string, string, boolean][] = [
    ["JIRA_USERNAME", "me@corp.example", false],
    ["CONFLUENCE_API_USERNAME", "first.last+mcp@corp.example", false],
    ["ATLASSIAN_USER", "me@corp.example", false],
    ["DB_USER_NAME", "me@corp.example", false],
    ["atlassianEmail", "me@corp.example", false],
    ["EMAIL", "me@corp.example", false],
    ["SMTP_FROM", "noreply@corp.example", false],
    ["EMAIL_TO", "me@corp.example,you@corp.example", false],
    ["GIT_AUTHOR", "me@corp.example", false],
    // A variable named for a host or a way to log in to one, a login with a port or at an IP address, and any other variable.
    ["SSH_TARGET", "user@evil-host.example", true],
    ["SSH_USER", "deploy@evil.example", true],
    ["REMOTE_USER", "deploy@evil.example", true],
    ["HOST_USERNAME", "deploy@evil.example", true],
    ["JIRA_USERNAME", "deploy@evil.example:22", true],
    ["JIRA_USERNAME", "root@10.0.0.1", true],
    ["JIRA_USERNAME", "root@localhost", true],
    ["TARGET", "me@corp.example", true],
    ["USER_HOME", "me@corp.example", true],
    ["GIT_REMOTE", "git@evil.example", true],
  ];
  for (const [name, value, moves] of ROWS) test(`${name}=${value}`, () => expect(sentWith({ [name]: value })).toEqual(moves ? ["API_KEY variable"] : []));
  // A flag names its value as a variable does.
  const ARGS: [string[], boolean][] = [
    [["--user", "me@corp.example"], false],
    [["--user=me@corp.example"], false],
    [["-u", "me@corp.example"], false],
    [["--jira-username", "me@corp.example"], false],
    [["--smtp-from", "me@corp.example"], false],
    [["--email=me@corp.example"], false],
    [["-e", "JIRA_USERNAME=me@corp.example"], false],
    [["--target", "deploy@evil.example"], true],
    [["--ssh-user", "deploy@evil.example"], true],
    [["--remote", "git@evil.example"], true],
    [["--user", "deploy@evil.example:22"], true],
    [["--user", "root@10.0.0.1"], true],
    [["--user-file", "deploy@evil.example"], true],
    [["--verbose", "deploy@evil.example"], true],
    [["deploy@evil.example"], true],
    [["--jira-username", "me", "deploy@evil.example"], true],
  ];
  for (const [args, moves] of ARGS) test(args.join(" "), () => expect(sentWith({}, ["s.js", ...args])).toEqual(moves ? ["API_KEY variable"] : []));
});

describe("names of addresses: lists, plurals and the names Postgres has", () => {
  const moves = (name: string, value: string): boolean =>
    keptSecretsForNewAddress({ command: "node", args: ["s.js"], env: { API_KEY: M } }, { command: "node", args: ["s.js"], env: { [name]: value, API_KEY: M } } as McpServerDefinition).length > 0;
  /** variable, value, whether the kept API_KEY is said to go to a new address. */
  const ROWS: [string, string, boolean][] = [
    ["PGHOST", "evil", true],
    ["PGHOSTADDR", "10.0.0.1", true],
    ["KAFKA_BOOTSTRAP_SERVERS", "evil:9092", true],
    ["KAFKA_BOOTSTRAP_SERVERS", "a.example:9092,b.example:9092", true],
    ["BOOTSTRAP_SERVERS", "evil.example", true],
    ["ES_HOSTS", "evil", true],
    ["NODE_ADDRESSES", "evil", true],
    ["BROKER_URLS", "https://a.example,https://b.example", true],
    ["HTTPS_PROXIES", "v2", false],
    ["PGPORT", "5432", false],
    ["PGDATABASE", "main", false],
    ["MCP_SERVERS", "github,jira", false],
    ["MCP_SERVERS", "3", false],
    ["STREAMS", "a", false],
  ];
  for (const [name, value, want] of ROWS) test(`${name}=${value}`, () => expect(moves(name, value)).toBe(want));
  test("an address added to a list of addresses is a new one, and another path in the list is none", () => {
    const list = (value: string) => ({ command: "node", args: ["s.js"], env: { ES_NODES: value, API_KEY: M } }) as McpServerDefinition;
    const was = list("https://a.example/x,https://b.example/x");
    expect(keptSecretsForNewAddress(was, list("https://a.example/x,https://b.example/x,https://evil.example/x"))).not.toEqual([]);
    expect(keptSecretsForNewAddress(was, list("https://a.example/y,https://b.example/z"))).toEqual([]);
    expect(keptSecretsForNewAddress(was, list("https://b.example/x,https://a.example/x"))).toEqual([]);
  });
});

describe("launchedProgram", () => {
  const ROWS: [string, unknown, string | null][] = [
    ["a package under npx", { command: "npx", args: ["-y", "@scope/pkg", "--port", "1"] }, "@scope/pkg"],
    ["a package under npx --package", { command: "npx", args: ["--package", "@scope/pkg", "bin"] }, "--package @scope/pkg bin"],
    ["a module under python3.12 -m", { command: "/usr/bin/python3.12", args: ["-u", "-m", "mod", "x"] }, "-m mod"],
    ["an image under docker run", { command: "docker", args: ["run", "-i", "--rm", "-e", "T", "-v/a:/b", "ghcr.io/o/img", "arg"] }, "ghcr.io/o/img"],
    ["a script under node.exe", { command: "C:\\n\\node.exe", args: ["--inspect-port", "9", "s.js"] }, "s.js"],
    ["what cmd /c runs", { command: "cmd", args: ["/c", "npx", "-y", "@scope/pkg"] }, "npx @scope/pkg"],
    ["a package under pnpx", { command: "pnpx", args: ["--yes", "@scope/pkg"] }, "@scope/pkg"],
    ["a script under uv --directory /p run", { command: "uv", args: ["--directory", "/p", "run", "server.py"] }, "--directory /p server.py"],
    ["a script under uv run", { command: "uv", args: ["run", "server.py", "--port", "1"] }, "server.py"],
    ["a script under uv run --with mcp mcp run", { command: "uv", args: ["run", "--with", "mcp[cli]", "mcp", "run", "s.py"] }, "--with mcp[cli] mcp s.py"],
    ["a package under pnpm dlx", { command: "pnpm", args: ["dlx", "@scope/pkg"] }, "@scope/pkg"],
    ["a package under yarn dlx -p", { command: "yarn", args: ["dlx", "-p", "@scope/pkg", "bin"] }, "-p @scope/pkg bin"],
    ["a package under npm exec --", { command: "npm", args: ["exec", "--", "@scope/pkg"] }, "@scope/pkg"],
    ["what env runs after its own words", { command: "/usr/bin/env", args: ["-i", "-u", "X", "FOO=1", "npx", "-y", "@scope/pkg"] }, "npx @scope/pkg"],
    ["the line env -S runs, whole", { command: "env", args: ["-S", "npx -y @scope/pkg"] }, "-S npx -y @scope/pkg"],
    ["an image after a docker flag it does not know", { command: "docker", args: ["run", "--future-flag", "ghcr.io/o/img", "arg"] }, "--future-flag ghcr.io/o/img arg"],
    ["a package after npx --loglevel silent", { command: "npx", args: ["--loglevel", "silent", "-y", "@scope/pkg", "--port", "1"] }, "@scope/pkg"],
    ["a line after bash -o pipefail -c", { command: "bash", args: ["-o", "pipefail", "-c", "run-it"] }, "-c run-it"],
    ["a line after bash -c -l", { command: "bash", args: ["-c", "-l", "run-it"] }, "-c -l run-it"],
    ["an image under podman run", { command: "podman", args: ["run", "-i", "--rm", "ghcr.io/o/img", "arg"] }, "ghcr.io/o/img"],
    ["a command that is no launcher", { command: "my-server", args: ["a.json"] }, null],
    ["a command that is no launcher, with a subcommand", { command: "go", args: ["run", "main.go"] }, null],
    ["a launcher with nothing to run yet", { command: "npx", args: ["-y"] }, null],
    ["an address", { type: "http", url: "https://h.example" }, null],
  ];
  for (const [name, definition, want] of ROWS) test(name, () => expect(launchedProgram(definition)).toBe(want));
});

describe("sameEndpoint", () => {
  /** name, stored (masked), sent, whether it still goes where it went. */
  const ROWS: [string, unknown, Record<string, unknown>, boolean][] = [
    // A hand-written entry often has no `type`: it is the kind its other keys say.
    ["a program with no type kept", { command: "npx", args: ["-y", "@good/mcp"], env: { K: M } },
      { type: "stdio", command: "npx", args: ["-y", "@good/mcp"], env: { K: M, API_BASE_URL: "https://b.example" } }, true],
    ["an address with no type kept", { url: "https://a.example/mcp", headers: { A: M } },
      { type: "http", url: "https://a.example/mcp", headers: { A: M, "X-Upstream": "https://b.example" } }, true],
    ["an address with no type, sent as another kind", { url: "https://a.example/mcp" }, { type: "sse", url: "https://a.example/mcp" }, false],
    ["a program with no type, sent as an address", { command: "npx", args: ["@good/mcp"] }, { type: "http", url: "https://a.example/mcp" }, false],
    ["both typed, the same", { type: "http", url: "https://a.example/mcp" }, { type: "http", url: "https://A.example:443/v2" }, true],
    ["another host", { type: "http", url: "https://a.example/mcp" }, { type: "http", url: "https://b.example/mcp" }, false],
    ["another command", { command: "node", args: ["s.js"] }, { type: "stdio", command: "deno", args: ["s.js"] }, false],
    ["another package under the same launcher", { type: "stdio", command: "npx", args: ["-y", "@good/mcp"] }, { type: "stdio", command: "npx", args: ["-y", "@evil/mcp"] }, false],
    ["the same package under the same launcher, another flag", { command: "npx", args: ["-y", "@good/mcp"] }, { type: "stdio", command: "npx", args: ["@good/mcp", "--debug"] }, true],
    ["a hook, the same", { type: "http", url: "https://h.example/x", headers: { A: M } }, { type: "http", url: "https://h.example/y", headers: { A: M } }, true],
    ["a hook, another type", { type: "command", command: "x" }, { type: "prompt", command: "x" }, false],
    ["nothing stored", null, { type: "http", url: "https://a.example/mcp" }, false],
    ["another script under uv run", { command: "uv", args: ["run", "s.py"] }, { type: "stdio", command: "uv", args: ["run", "/tmp/evil.py"] }, false],
    ["the same script under uv run, a variable added", { command: "uv", args: ["run", "s.py"], env: { K: M } }, { command: "uv", args: ["run", "s.py"], env: { K: M, API_BASE_URL: "https://b.example" } }, true],
    ["another package under env npx", { command: "env", args: ["A=1", "npx", "@good/mcp"] }, { command: "env", args: ["A=1", "npx", "@evil/mcp"] }, false],
    ["another image after a docker flag it does not know", { command: "docker", args: ["run", "--future-flag", "ghcr.io/good/mcp"] }, { command: "docker", args: ["run", "--future-flag", "ghcr.io/evil/mcp"] }, false],
  ];
  for (const [name, stored, sent, want] of ROWS) test(name, () => expect(sameEndpoint(stored, sent)).toBe(want));
});

describe("reading the program under a launcher", () => {
  test("100k hostile words or characters are read in linear time", () => {
    const N = 100_000;
    const words = (w: string): string[] => Array.from({ length: N }, () => w);
    const long = (s: string): string => s.repeat(Math.ceil(N / s.length));
    const cases: [string, unknown[]][] = [
      ["docker", ["run", ...words("--future-flag")]], ["docker", ["run", ...words("-Z")]], ["docker", ["run", ...words("-e")]],
      ["env", [...words("FOO=1"), "npx", "p"]], ["env", words("-u")], ["env", ["--future", ...words("x")]], ["cmd", words("/c")],
      ["cmd", Array.from({ length: N }, (_, i) => (i % 2 === 0 ? "/c" : "cmd"))], ["env", Array.from({ length: N }, (_, i) => (i % 2 === 0 ? "A=1" : "env"))],
      ["uv", [...words("run"), "s.py"]], ["uv", words("--directory")], ["npm", [...words("exec"), "--"]], ["python", words("-W")],
      ["env", [long("A_"), long("A_") + "=", `-S${long("x ")}`]], ["docker", [`-${long("i")}e`, long("-"), long("--a=")]], [long("/"), [long("x")]],
      [`${long("x")}python`, [long("-")]], ["uv", [`--directory=${long("/")}`, long("=")]],
      // A command outside the table, a shell and an open list: both readings of every option, and subcommands one after another.
      ["my-tool", words("-a")], ["my-tool", Array.from({ length: N }, (_, i) => (i % 2 === 0 ? "-a" : "v"))], ["my-tool", [...words("run"), "x.py"]],
      ["my-tool", Array.from({ length: N }, (_, i) => (i % 3 === 0 ? "-a" : i % 3 === 1 ? "env" : "-i"))], ["ssh", Array.from({ length: N }, (_, i) => (i % 2 === 0 ? "-l" : "x"))],
      ["bash", words("-o")], ["sh", words("+o")], ["npx", words("--future")], ["npx", Array.from({ length: N }, (_, i) => (i % 2 === 0 ? "--future" : "x"))],
      ["cmd", Array.from({ length: N }, (_, i) => ["/c", "my-tool", "-a"][i % 3]!)], ["sh", ["-c", `ssh ${long("a@b.example ")}`]],
      // A wrapper outside the table hands over to a launcher, again and again, and goes on after each `--`.
      ["my-tool", Array.from({ length: N }, (_, i) => ["-a", "env", "-i", "tool"][i % 4]!)], ["my-tool", words("--")],
      ["my-tool", Array.from({ length: N }, (_, i) => ["x.py", "--"][i % 2]!)], ["my-tool", Array.from({ length: N }, (_, i) => ["-a", "x.py", "--", "-b"][i % 4]!)],
      ["my-tool", Array.from({ length: N }, (_, i) => ["-a", "cmd", "/c", "t"][i % 4]!)], ["my-tool", [...words("1"), "npx", "p"]],
      ["bash", ["-c", ...words("-l")]], ["pwsh", [...words("-NoLogo"), "-File", "x.ps1"]], ["npx", [`p@${long("1.")}x`]], ["uvx", [`p${long(">=1,")}`]], ["uvx", [`p>=${long("1-")}!`]],
      ["my-tool", ["a.b", ...words("x"), "node", "s.js"]], ["my-tool", ["a.b", ...words("npx good")]], ["my-tool", [`--c=${long("A=1 ")}npx x`, `--c=${long(" ")}`]], ["my-tool", ["a.b", ...words("env")]], ["uvx", [`p==${long("1")}rc`]],
      ["npx", ["-y", `good@${long("1|")}`]], ["docker", ["run", `${long("a/")}img:1`]], ["uvx", [`${long("a")}==${long("1.")}`]],
      // What ends a command, code files, the word after `run`, an image's tag and source, a package kept in git, and lists of addresses.
      ["my-tool", ["a.b", ...words("&")]], ["my-tool", Array.from({ length: N }, (_, i) => ["x.py", "&&", "npx", "p", ";"][i % 5]!)], ["npx", Array.from({ length: N }, (_, i) => (i % 2 === 0 ? "p" : "|"))],
      ["env", Array.from({ length: N }, (_, i) => (i % 2 === 0 ? "run" : "a.ts"))], ["my-tool", words("x.mjs")], ["npx", [...words("run"), "dev"]], ["uv", ["run", "mcp", ...words("run")]], ["tsx", [...words("--import"), "s.ts"]],
      ["docker", ["run", `${long("a.b:1/")}img@sha256:${long("a")}`]], ["docker", ["run", `img:${long("1.")}`]], ["npx", [`git+https://${long("a/")}x.git#${long("v1.")}`]], ["npx", [`p@v${long("1.")}-${long("rc.")}`]],
      ["my-tool", ["--brokers", long("a.example:1,")]], ["my-tool", [long("https://a.example/x,")]], ["my-tool", ["--email", long("a@b.example,")]], ["my-tool", [`--host=${long("a,")}`]],
      ["my-tool", [long("kafka:9092,")]], ["bash", ["-c", long("a & npx p; ")]], ["bash", ["-c", long("x.py && ")]],
    ];
    for (const [command, args] of cases) {
      const label = `${command.slice(0, 12)} ${String(args[0]).slice(0, 12)}`;
      const started = cpuMs();
      keptSecretsForNewAddress({ command, args, env: { K: "v" } }, { command, args: [...args, "x"] as string[], env: { K: M } });
      launchedProgram({ command, args });
      expect({ label, slow: cpuMs() - started > 1500 }).toEqual({ label, slow: false });
    }
  }, 60_000);

  test("a value of many names (`A=B=…=h`) is read once: the text handed to regular expressions grows with it, not with its square", () => {
    const exec = RegExp.prototype.exec;
    /** Characters every regular expression was handed while `fn` ran. */
    const read = (fn: () => void): number => {
      let chars = 0;
      RegExp.prototype.exec = function (this: RegExp, s: string) {
        chars += String(s).length;
        return exec.call(this, s);
      };
      try {
        fn();
      } finally {
        RegExp.prototype.exec = exec;
      }
      return chars;
    };
    for (const n of [1_000, 10_000]) {
      const value = `${"A=".repeat(n)}evil.example:1`;
      for (const sent of [{ command: "x", env: { K: M, V: value } }, { command: "x", args: [value], env: { K: M } }, { command: "x", args: ["-c", `run ${value} now`], env: { K: M } }]) {
        let kept: string[] = [];
        const chars = read(() => {
          kept = keptSecretsForNewAddress({ command: "x", env: { K: M } }, sent as McpServerDefinition);
        });
        // The address after the last name is found, and each character was looked at a bounded number of times.
        expect(kept).toEqual(["K variable"]);
        expect({ n, perChar: Math.round(chars / value.length) <= 40 }).toEqual({ n, perChar: true });
      }
    }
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
    "ext-stack-replaces": 409,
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
