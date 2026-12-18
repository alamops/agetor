import { describe, expect, test } from "bun:test";
import type { ManagerSlashTarget } from "./claude-ext.ts";
import { isValidMcpServerName, managerSlashTarget, parseClaudeMcpAddLine, parseMcpJsonPaste } from "./claude-ext-parse.ts";

describe("managerSlashTarget", () => {
  const ROWS: [string, ManagerSlashTarget | null][] = [
    ["/mcp", { tab: "servers" }],
    ["/mcp ", { tab: "servers" }],
    ["/mcp\n", { tab: "servers" }],
    ["/mcp reconnect x", { tab: "servers", focus: "x", intent: "reconnect" }],
    ["/mcp enable x", { tab: "servers", focus: "x", intent: "enable" }],
    ["/mcp disable claude.ai Example", { tab: "servers", focus: "claude.ai Example", intent: "disable" }],
    ["/mcp reconnect", { tab: "servers" }],
    // A sentence after the command is a message for Claude, not an argument.
    ["/mcp something else", null],
    ["/plugin", { tab: "plugins" }],
    ["/plugins", { tab: "plugins" }],
    ["/plugin install a@b", { tab: "plugins", intent: "install", argument: "a@b" }],
    ["/plugin install a@b --scope project", { tab: "plugins", intent: "install", argument: "a@b" }],
    ["/plugin install --scope project a@b", { tab: "plugins", intent: "install", argument: "a@b" }],
    ["/plugin install", { tab: "plugins" }],
    ["/plugin marketplace add src", { tab: "plugins", intent: "marketplace-add", argument: "src" }],
    ["/plugin marketplace", { tab: "plugins" }],
    ["/plugin uninstall a@b", { tab: "plugins", focus: "a@b" }],
    ["/skills", { tab: "skills" }],
    ["/permissions", { tab: "permissions" }],
    ["/allowed-tools", { tab: "permissions" }],
    ["/hooks", { tab: "hooks" }],
    ["/status", { tab: "account" }],
    ["/login", { tab: "account", intent: "login" }],
    ["/reload-plugins", { tab: "plugins", intent: "reload" }],
    ["/mcpx", null],
    ["/mcp-x", null],
    ["run /mcp", null],
    ["/model", null],
    ["", null],
    ["/", null],
    ["/mcp\nplease fix the first server", null],
    ["/mcp reconnect x\nand then go on", null],

    // Messages that start with a command: each goes to Claude as it is.
    ["/login page returns 500 after the deploy, fix it", null],
    ["/status of the deploy?", null],
    ["/mcp reconnect the thing that broke yesterday", null],
    ["/mcp reconnect x please", null],
    ["/mcp why is github failing", null],
    ["/skills are not loading", null],
    ["/permissions: why was Bash denied?", null],
    ["/hooks run twice", null],
    ["/reload-plugins did nothing", null],
    ["/plugin install fails with a 404", null],
    ["/plugin install a@b and then c@d", null],
    ["/plugin marketplace add is broken", null],
    ["/plugin uninstall a@b please", null],
    ["/plugin something else", null],
    ["/allowed-tools?", null],
    ["/login\tnow", null],

    // The forms it understands, with blanks around and between the words.
    ["  /login  ", { tab: "account", intent: "login" }],
    ["/mcp  reconnect\tgithub ", { tab: "servers", focus: "github", intent: "reconnect" }],
    ["/mcp enable my_server.v2", { tab: "servers", focus: "my_server.v2", intent: "enable" }],
    ["/mcp reconnect -x", null],
    ["/plugin install a", { tab: "plugins", intent: "install", argument: "a" }],
    ["/plugins install a@b -s user", { tab: "plugins", intent: "install", argument: "a@b" }],
    ["/plugin install a@b --scope=local", { tab: "plugins", intent: "install", argument: "a@b" }],
    ["/plugin install a@b --scope team", null],
    ["/plugin install a@b --force", null],
    ["/plugin marketplace add owner/repo --scope project", { tab: "plugins", intent: "marketplace-add", argument: "owner/repo" }],
    ["/plugin marketplace add --scope user https://git.example/o/r.git", { tab: "plugins", intent: "marketplace-add", argument: "https://git.example/o/r.git" }],
    ["/plugin marketplace add /Users/me/market", { tab: "plugins", intent: "marketplace-add", argument: "/Users/me/market" }],
    ["/plugin marketplace add --scope", null],
    ["/plugin marketplace add a b", null],
    ["/plugin update a@b --scope project", { tab: "plugins", focus: "a@b" }],
    ["/plugin enable a", { tab: "plugins", focus: "a" }],

    // A plugin's server is named `plugin:<plugin>:<server>`.
    ["/mcp reconnect plugin:foo:api", { tab: "servers", focus: "plugin:foo:api", intent: "reconnect" }],
    ["/mcp enable plugin:my-plugin:srv.v2", { tab: "servers", focus: "plugin:my-plugin:srv.v2", intent: "enable" }],
    ["/mcp disable plugin:foo:api", { tab: "servers", focus: "plugin:foo:api", intent: "disable" }],
    ["/mcp reconnect plugin:foo:api please", null],
    ["/mcp reconnect plugin:foo:api:x", null],

    // A connector's name of more than one word is taken only when the session knows it (below); else it is a sentence.
    ["/mcp reconnect claude.ai keeps failing", null],
    ["/mcp enable claude.ai is broken", null],
    ["/mcp reconnect claude.ai Example Drive", null],
  ];
  for (const [text, want] of ROWS) test(JSON.stringify(text), () => expect(managerSlashTarget(text)).toEqual(want));

  describe("with the names the session knows", () => {
    const known = (name: string): boolean => ["claude.ai Example Drive", "claude.ai Example", "docs"].includes(name);
    const KNOWN_ROWS: [string, ManagerSlashTarget | null][] = [
      ["/mcp reconnect claude.ai Example Drive", { tab: "servers", focus: "claude.ai Example Drive", intent: "reconnect" }],
      ["/mcp disable claude.ai Example", { tab: "servers", focus: "claude.ai Example", intent: "disable" }],
      // Not one of its connectors: the words go to Claude.
      ["/mcp reconnect claude.ai keeps failing", null],
      ["/mcp enable claude.ai broke", null],
      // A name of one word, or a plugin's server, is a command, known or not.
      ["/mcp reconnect docs", { tab: "servers", focus: "docs", intent: "reconnect" }],
      ["/mcp reconnect other", { tab: "servers", focus: "other", intent: "reconnect" }],
      ["/mcp reconnect plugin:foo:api", { tab: "servers", focus: "plugin:foo:api", intent: "reconnect" }],
      ["/mcp", { tab: "servers" }],
      ["/plugin install a@b", { tab: "plugins", intent: "install", argument: "a@b" }],
    ];
    for (const [text, want] of KNOWN_ROWS) test(JSON.stringify(text), () => expect(managerSlashTarget(text, known)).toEqual(want));
  });
});

describe("isValidMcpServerName", () => {
  test("what claude takes, and never an option", () => {
    for (const n of ["a", "my-server", "My_Server2", "_x"]) expect(isValidMcpServerName(n)).toBe(true);
    for (const n of ["", "-s", "--scope", "a b", "a.b", "plugin:a:b", "a\n", "__proto__", "constructor", "prototype"]) expect(isValidMcpServerName(n)).toBe(false);
  });
});

describe("parseClaudeMcpAddLine", () => {
  // The five examples `claude mcp add --help` prints (2.1.348), with other names.
  const server = (name: string, definition: Record<string, unknown>, more: Record<string, unknown> = {}) =>
    ({ ok: true, kind: "server", name, definition, needsClientSecret: false, ...more });
  const ROWS: [string, Record<string, unknown>][] = [
    ["claude mcp add --transport http errors https://mcp.errors.example/mcp", server("errors", { type: "http", url: "https://mcp.errors.example/mcp" })],
    [
      'claude mcp add --transport http scan https://app.scan.example/api/mcp --header "Authorization: Bearer ..."',
      server("scan", { type: "http", url: "https://app.scan.example/api/mcp", headers: { Authorization: "Bearer ..." } }),
    ],
    ["claude mcp add my-server -e API_KEY=xxx -- node ./my-server.js", server("my-server", { type: "stdio", command: "node", args: ["./my-server.js"], env: { API_KEY: "xxx" } })],
    ["claude mcp add my-server -- my-command --some-flag arg1", server("my-server", { type: "stdio", command: "my-command", args: ["--some-flag", "arg1"] })],
    ["claude mcp add --web notes https://mcp.notes.example/mcp", { ok: true, kind: "connector", name: "notes", url: "https://mcp.notes.example/mcp" }],

    ["claude mcp add -s user -e A=1 -e 'B=two words' --scope-less", { ok: false, error: 'Unknown option --scope-less. Put "--" before the server\'s own command and its options.' }],
    ["claude mcp add --env A=1 B=2 name -- npx -y pkg", server("name", { type: "stdio", command: "npx", args: ["-y", "pkg"], env: { A: "1", B: "2" } })],
    ["claude mcp add --scope=project name cmd", server("name", { type: "stdio", command: "cmd" }, { scope: "project" })],
    ["claude mcp add -slocal name cmd", server("name", { type: "stdio", command: "cmd" }, { scope: "local" })],
    ["$ claude mcp add name -- sh -c 'echo \"$HOME\" | cat'", server("name", { type: "stdio", command: "sh", args: ["-c", 'echo "$HOME" | cat'] })],
    ['claude mcp add name -- cmd "a \\"b\\" \\n" c\\ d ""', server("name", { type: "stdio", command: "cmd", args: ['a "b" \\n', "c d", ""] })],
    ["claude mcp add \\\n  --transport sse \\\n  name https://h.example/sse", server("name", { type: "sse", url: "https://h.example/sse" })],
    [
      "claude mcp add -t http -H 'A: b:c' 'X-D:e' --client-id cid --client-secret --callback-port 8080 name https://h.example",
      server("name", { type: "http", url: "https://h.example", headers: { A: "b:c", "X-D": "e" }, oauth: { clientId: "cid", callbackPort: 8080 } }, { needsClientSecret: true }),
    ],
    ["claude mcp add name -t http 'https://${HOST}/mcp'", server("name", { type: "http", url: "https://${HOST}/mcp" })],
    ["/opt/bin/claude mcp add name cmd --", server("name", { type: "stdio", command: "cmd" })],

    // A Windows path keeps its backslashes; a shell's escapes still work.
    ["claude mcp add name -- C:\\tools\\server.exe --dir D:\\data\\x", server("name", { type: "stdio", command: "C:\\tools\\server.exe", args: ["--dir", "D:\\data\\x"] })],
    ["C:\\Users\\me\\claude.exe mcp add name -- node C:\\\\x\\\\y.js", server("name", { type: "stdio", command: "node", args: ["C:\\x\\y.js"] })],
    ['claude mcp add name -- cmd a\\ b \\"q\\" \\$x \\\\n \\#', server("name", { type: "stdio", command: "cmd", args: ["a b", '"q"', "$x", "\\n", "#"] })],
    ["claude mcp add name -- cmd 'C:\\a b\\c' \"C:\\d\"", server("name", { type: "stdio", command: "cmd", args: ["C:\\a b\\c", "C:\\d"] })],
    // An unquoted word that is a Windows network path keeps every backslash.
    ["claude mcp add name -- \\\\server\\share\\tool.exe --dir \\\\files-01.corp\\d$\\x\\", server("name", { type: "stdio", command: "\\\\server\\share\\tool.exe", args: ["--dir", "\\\\files-01.corp\\d$\\x\\"] })],
    ["\\\\srv\\apps\\claude.exe mcp add name -- \\\\wsl$\\Ubuntu\\x \\\\h\\s", server("name", { type: "stdio", command: "\\\\wsl$\\Ubuntu\\x", args: ["\\\\h\\s"] })],
    ["claude mcp add name -- \\\\srv\\a\\\\b\\(c\\$d\\ e", server("name", { type: "stdio", command: "\\\\srv\\a\\\\b\\(c\\$d\\", args: ["e"] })],
    ["claude mcp add name -- \\\\srv\\share\\x.exe\\\n  --flag", server("name", { type: "stdio", command: "\\\\srv\\share\\x.exe", args: ["--flag"] })],
    // Any other word reads as before: an escaped path, one in quotes or with a quote in it, and two backslashes that begin no path.
    ["claude mcp add name -- \\\\\\\\srv\\\\share\\\\x", server("name", { type: "stdio", command: "\\\\srv\\share\\x" })],
    ["claude mcp add name -- cmd '\\\\srv\\share' \"\\\\srv\\share\" \\\\srv\\a\\\"b", server("name", { type: "stdio", command: "cmd", args: ["\\\\srv\\share", "\\srv\\share", "\\srv\\a\"b"] })],
    ["claude mcp add name -- cmd \\\\srv \\\\ \\\\.\\pipe\\x a\\\\srv\\share --dir=\\\\srv\\share", server("name", { type: "stdio", command: "cmd", args: ["\\srv", "\\", "\\.\\pipe\\x", "a\\srv\\share", "--dir=\\srv\\share"] })],
    // An unquoted # at the start of a word starts a comment.
    ["claude mcp add -t http name https://h.example/mcp # the team's server", server("name", { type: "http", url: "https://h.example/mcp" })],
    ["claude mcp add name -- cmd #$HOME `x` & rm", server("name", { type: "stdio", command: "cmd" })],
    ["claude mcp add name -- cmd a#b '#c' \\#d", server("name", { type: "stdio", command: "cmd", args: ["a#b", "#c", "#d"] })],
  ];
  for (const [line, want] of ROWS) test(line, () => expect(parseClaudeMcpAddLine(line) as Record<string, unknown>).toEqual(want));

  const ERRORS: [string, RegExp][] = [
    ["", /starts with "claude mcp add"/],
    ["npx server", /starts with "claude mcp add"/],
    ["claude mcp list", /not "claude mcp list"/],
    ["claude mcp add-json a '{}'", /Paste its JSON/],
    ["claude mcp add", /name is missing/],
    ["claude mcp add name", /command that starts the server is missing/],
    ["claude mcp add name npx -y pkg", /Unknown option -y/],
    ["claude mcp add --xaa name cmd", /Unknown option --xaa/],
    ["claude mcp add -s team name cmd", /Unknown scope "team"/],
    ["claude mcp add -t ws name https://h.example", /Unknown transport "ws"/],
    ["claude mcp add -t http name", /address is missing/],
    ["claude mcp add -t http name h.example", /must start with http/],
    ["claude mcp add -t http name https://h.example extra", /Unexpected "extra"/],
    ["claude mcp add name https://h.example", /Add --transport http/],
    ["claude mcp add -t http -e A=1 name https://h.example", /-e works only with a command/],
    ["claude mcp add -H 'A: b' name cmd", /--header works only with/],
    ["claude mcp add --web -s user name https://h.example", /--scope cannot be used with --web/],
    ["claude mcp add --web name", /--web needs/],
    ["claude mcp add -- --name cmd", /"--name" is not a valid server name/],
    ["claude mcp add name cmd --scope", /--scope needs a value/],
    ["claude mcp add -s user -s local name cmd", /--scope is given twice/],
    ["claude mcp add -t http --callback-port 70000 name https://h.example", /from 1 to 65535/],
    ["claude mcp add name 'cmd", /single quote is not closed/],
    ["claude mcp add name cmd && rm x", /"&" needs a shell/],
    ['claude mcp add -t http name https://h.example -H "A: $MY_VALUE"', /\$MY_VALUE/],
    ["claude mcp add name -- ~/bin/x", /fill in ~/],
    ["claude mcp add a cmd\nclaude mcp add b cmd", /Two lines/],
    ["claude mcp add a cmd # one\nclaude mcp add b cmd", /Two lines/],
  ];
  for (const [line, want] of ERRORS) {
    test(`refused: ${line}`, () => {
      const got = parseClaudeMcpAddLine(line);
      expect(got.ok).toBe(false);
      expect(got.ok ? "" : got.error).toMatch(want);
    });
  }

  test("an error never repeats an option's value", () => {
    for (const line of [
      "claude mcp add -t http name https://h.example -H X-Api-Key: hunter2value",
      "claude mcp add -t http name https://h.example -H hunter2value",
      "claude mcp add name -e hunter2value -- cmd",
      "claude mcp add --token=hunter2value name cmd",
    ]) {
      const got = parseClaudeMcpAddLine(line);
      expect(got.ok).toBe(false);
      expect(JSON.stringify(got)).not.toContain("hunter2value");
    }
  });
});

describe("parseMcpJsonPaste", () => {
  test("one definition, kept whole", () => {
    const definition = { type: "stdio", command: "c", args: ["a"], env: { K: "v" }, timeout: 5 };
    expect(parseMcpJsonPaste(JSON.stringify(definition)) as unknown).toEqual({ ok: true, servers: [{ name: null, definition }] });
  });
  test("named servers, with and without the mcpServers wrapper", () => {
    const map = { a: { command: "c" }, b: { type: "http", url: "https://h.example", headersHelper: "./h.sh" } };
    const want = { ok: true, servers: [{ name: "a", definition: map.a }, { name: "b", definition: map.b }] };
    expect(parseMcpJsonPaste(JSON.stringify(map)) as unknown).toEqual(want);
    expect(parseMcpJsonPaste(JSON.stringify({ other: 1, mcpServers: map })) as unknown).toEqual(want);
  });
  test("an address with no type is http, which Claude would refuse to guess", () => {
    expect(parseMcpJsonPaste('{"url":"https://h.example"}') as unknown).toEqual({ ok: true, servers: [{ name: null, definition: { type: "http", url: "https://h.example" } }] });
  });
  test("servers that are called like a definition's keys", () => {
    const got = parseMcpJsonPaste('{"url":{"command":"c"},"type":{"command":"d"}}');
    expect(got.ok && got.servers.map((s) => s.name)).toEqual(["url", "type"]);
  });
  const ERRORS: [string, RegExp][] = [
    ['{"a": hunter2value}', /not valid JSON/],
    ["[]", /JSON object/],
    ["{}", /no server/],
    ['{"mcpServers":{}}', /no server/],
    ['{"mcpServers":[]}', /"mcpServers" is not an object/],
    ['{"a b":{"command":"c"}}', /"a b" is not a valid server name/],
    ['{"__proto__":{"command":"c"}}', /not a valid server name/],
    ['{"--scope":{"command":"c"}}', /"--scope" is not a valid server name/],
    ['{"a":{"command":"c"},"b":{}}', /"b" needs a "command" or a "url"/],
    ['{"a":{"type":"http"}}', /"a" needs a "url"/],
    ['{"type":"claudeai-proxy","url":"https://h"}', /unknown "type"/],
    ['{"command":"c","args":"x"}', /"args"/],
    ['{"command":"c","env":{"K":1}}', /"env"/],
    ['{"type":"http","url":"https://h","headers":["hunter2value"]}', /"headers"/],
  ];
  for (const [text, want] of ERRORS) {
    test(`refused: ${text}`, () => {
      const got = parseMcpJsonPaste(text);
      expect(got.ok ? "" : got.error).toMatch(want);
      expect(JSON.stringify(got)).not.toContain("hunter2value");
    });
  }
});
