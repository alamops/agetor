import { describe, expect, test } from "bun:test";
import type { ManagerSlashTarget } from "./claude-ext.ts";
import { isValidMcpServerName, looksLikeMcpJson, managerSlashTarget, parseClaudeMcpAddLine, parseMcpJsonPaste } from "./claude-ext-parse.ts";

/** Time this process has worked, not the time that passed: a busy machine makes nothing here look slow. */
const cpuMs = (): number => process.cpuUsage().user / 1000;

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
    // So does one inside a longer word, and in double quotes the two it begins with stay.
    ["claude mcp add name -- cmd --dir=\\\\srv\\share\\x A,\\\\srv\\c$\\y", server("name", { type: "stdio", command: "cmd", args: ["--dir=\\\\srv\\share\\x", "A,\\\\srv\\c$\\y"] })],
    ['claude mcp add name -- cmd "\\\\srv\\share" "--dir=\\\\srv\\a b\\x" --dir="\\\\srv\\share"', server("name", { type: "stdio", command: "cmd", args: ["\\\\srv\\share", "--dir=\\\\srv\\a b\\x", "--dir=\\\\srv\\share"] })],
    ['claude mcp add name -e "P=C:\\x;\\\\srv\\share" -- cmd "run \\\\srv\\share\\x.cmd"', server("name", { type: "stdio", command: "cmd", args: ["run \\\\srv\\share\\x.cmd"], env: { P: "C:\\x;\\\\srv\\share" } })],
    // Any other word reads as before: an escaped path, one with a quote in it, and two backslashes that begin no path.
    ["claude mcp add name -- \\\\\\\\srv\\\\share\\\\x", server("name", { type: "stdio", command: "\\\\srv\\share\\x" })],
    ["claude mcp add name -- cmd '\\\\srv\\share' \"\\\\\\\\srv\\\\share\" \"C:\\\\x\" \"a\\\\srv\\share\" \\\\srv\\a\\\"b", server("name", { type: "stdio", command: "cmd", args: ["\\\\srv\\share", "\\\\srv\\share", "C:\\x", "a\\srv\\share", "\\srv\\a\"b"] })],
    ["claude mcp add name -- cmd \\\\srv \\\\ \\\\.\\pipe\\x a\\\\srv\\share --dir=\\\\srv --x=C:\\\\y", server("name", { type: "stdio", command: "cmd", args: ["\\srv", "\\", "\\.\\pipe\\x", "a\\srv\\share", "--dir=\\srv", "--x=C:\\y"] })],
    // In double quotes two backslashes are one, as in a shell, when what follows is no host and share.
    ['claude mcp add name -- cmd "\\\\d\\w+" "--re=\\\\s\\S" "\\\\ab\\c"', server("name", { type: "stdio", command: "cmd", args: ["\\d\\w+", "--re=\\s\\S", "\\\\ab\\c"] })],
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

  describe("typographic dashes and quotes", () => {
    const argsOf = (text: string): unknown => {
      const got = parseClaudeMcpAddLine(`claude mcp add name -- cmd ${text}`);
      return got.ok ? (got.kind === "server" ? (got.definition as { args?: string[] }).args : null) : got.error;
    };
    const DASHES = "\u2010\u2011\u2012\u2013\u2014\u2015\u2212\ufe58\ufe63\uff0d";
    const QUOTES = "\u2018\u2019\u201a\u201b\u201c\u201d\u201e\u201f";
    for (const sign of DASHES) {
      test(`U+${sign.charCodeAt(0).toString(16)} starts no word`, () => {
        for (const text of [sign, `${sign}y pkg`, `${sign}${sign}port 1`, `a ${sign}`, `${sign}-port 1`, `a \\\n${sign}y`]) expect(argsOf(text)).toMatch(new RegExp(`starts with “${sign}”, which is an? `));
        for (const [text, args] of [[`a${sign}b`, [`a${sign}b`]], [`--t=${sign}x`, [`--t=${sign}x`]], [`"${sign}y"`, [`${sign}y`]], [`'${sign} a'`, [`${sign} a`]], [`""${sign}`, [sign]], [`a # ${sign}y`, ["a"]]] as const) {
          expect(argsOf(text)).toEqual(args);
        }
      });
    }
    for (const sign of QUOTES) {
      test(`U+${sign.charCodeAt(0).toString(16)} stands at no edge of a word`, () => {
        for (const text of [sign, `${sign}a`, `a${sign}`, `K=${sign}a${sign}`, `a${sign} b`, `${sign}a b${sign}`, `K=x${sign}\t`, `'a'${sign}`, `${sign}"a"`]) expect(argsOf(text)).toContain(`the curly quote ${sign} at its edge`);
        for (const [text, args] of [[`it${sign}s`, [`it${sign}s`]], [`--t=${sign}x`, [`--t=${sign}x`]], [`"${sign}a b${sign}"`, [`${sign}a b${sign}`]], [`'K=${sign}'`, [`K=${sign}`]], [`a # ${sign}b`, ["a"]]] as const) {
          expect(argsOf(text)).toEqual(args);
        }
      });
    }
    test("the two lines people paste", () => {
      const error = (line: string): string => {
        const got = parseClaudeMcpAddLine(line);
        return got.ok ? "" : got.error;
      };
      expect(error("claude mcp add docs –transport http https://h.example/mcp")).toBe(
        "A part of the line starts with “–”, which is an en dash and not the “-” of an option. Type “-” or “--” there, or put the text in quotes to keep it as it is.");
      expect(error("claude mcp add docs —transport http https://h.example/mcp")).toContain("an em dash");
      // The value itself is not repeated.
      const curly = error("claude mcp add docs -e KEY=“hunter2value” -- cmd");
      expect(curly).toBe("A part of the line has the curly quote ” at its edge, which is no quote to a shell. Type ' or \" there, or put the text in quotes to keep it as it is.");
      expect(error("claude mcp add docs –hunter2value")).not.toContain("hunter2value");
    });
  });

  test("a long line of network paths, dashes or quotes is read once", () => {
    const fill = (s: string): string => s.repeat(Math.ceil(200_000 / s.length));
    for (const t of [fill("=\\\\a\\b"), `${fill(",\\\\a\\b")}'`, fill("=\\\\a"), `"${fill("=\\\\a\\b")}"`, `"${fill("\\\\")}"`, `"${fill("=\\\\a")}"`, `"=\\\\${fill("a")}"`, fill("a–"), fill("a’"), fill("\\\\a\\b ")]) {
      const started = cpuMs();
      parseClaudeMcpAddLine(`claude mcp add a -- ${t}`);
      expect({ t: t.slice(0, 12), slow: cpuMs() - started > 1000 }).toEqual({ t: t.slice(0, 12), slow: false });
    }
  });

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
  test("a property copied without the braces around it", () => {
    const want = { ok: true, servers: [{ name: "a", definition: { command: "c" } }] };
    for (const text of ['"mcpServers": {"a": {"command": "c"}}', ' "mcpServers" : {"a": {"command": "c"}},\n', '"a": {"command": "c"}', '"servers": {"a": {"command": "c"}}']) expect(parseMcpJsonPaste(text) as unknown).toEqual(want);
    expect(parseMcpJsonPaste('"a": {"command": "c"}, "b": {"command": "d"}')).toMatchObject({ servers: [{ name: "a" }, { name: "b" }] });
    expect(parseMcpJsonPaste('"command": "c", "args": ["x"]') as unknown).toEqual({ ok: true, servers: [{ name: null, definition: { command: "c", args: ["x"] } }] });
  });
  test("VS Code's servers", () => {
    const servers = { a: { type: "stdio", command: "c" }, b: { type: "http", url: "https://h.example" } };
    const want = { ok: true, servers: [{ name: "a", definition: servers.a }, { name: "b", definition: servers.b }] };
    expect(parseMcpJsonPaste(JSON.stringify({ servers })) as unknown).toEqual(want);
    expect(parseMcpJsonPaste(JSON.stringify({ inputs: [{ type: "promptString", id: "k" }], servers })) as unknown).toEqual(want);
    // A server that is called so, a definition with a key called so, and Claude's own form beside it, are read as before.
    expect(parseMcpJsonPaste('{"servers":{"command":"c"}}') as unknown).toEqual({ ok: true, servers: [{ name: "servers", definition: { command: "c" } }] });
    expect(parseMcpJsonPaste('{"command":"c","servers":{"a":{"command":"d"}}}') as unknown).toEqual({ ok: true, servers: [{ name: null, definition: { command: "c", servers: { a: { command: "d" } } } }] });
    expect(parseMcpJsonPaste('{"mcpServers":{"x":{"command":"c"}},"servers":{"a":{"command":"d"}}}')).toMatchObject({ servers: [{ name: "x" }] });
    for (const variable of ["${input:api-key}", "${workspaceFolder}", "${env:HOME}"]) {
      expect(parseMcpJsonPaste(JSON.stringify({ servers: { a: { command: "c", env: { K: variable, L: "hunter2value" } } } }))).toEqual({ ok: false, error: `${variable} is filled in by VS Code only. Put the value itself there.` });
    }
  });
  test("what looks like JSON, and what like a command line", () => {
    for (const text of ['{"a":1}', "[1]", '"mcpServers": {', '"a" : {', "// my servers\n{}", "/* x */ {}", "  {"]) expect({ text, json: looksLikeMcpJson(text) }).toEqual({ text, json: true });
    for (const text of ["", "claude mcp add a b", "/opt/bin/claude mcp add a b", "$ claude mcp add a b", '"C:\\x\\claude.exe" mcp add a b', "//srv/bin/claude mcp add a b", "# note"]) expect({ text, json: looksLikeMcpJson(text) }).toEqual({ text, json: false });
  });
  const ERRORS: [string, RegExp][] = [
    ['// hunter2value\n{"mcpServers": {"a": {"command": "c"}}}', /cannot have comments/],
    ['{"a": {"command": "c"} /* hunter2value */}', /cannot have comments/],
    ['{\n  "a": {"url": "https://h.example"}, // hunter2value\n}', /cannot have comments/],
    ['{"a": {"url": "https://h.example",}}', /Check its quotes, commas and braces/],
    // The first real cause is named: the quotes, also when a comment stands there too. The `//` of an address is no comment.
    ["{\u201ca\u201d:{\u201curl\u201d:\u201chttps://h.example/hunter2value\u201d}}", /only straight double quotes/],
    ["{'a':{'url':'https://h.example/hunter2value'}}", /only straight double quotes/],
    ["{'a':{'url':'https://h.example'}} // hunter2value", /only straight double quotes/],
    ['{"a":{"command": \'hunter2value\'}}', /only straight double quotes/],
    ['{"a":{"url":https://h.example/hunter2value}}', /Check its quotes, commas and braces/],
    ['{"a":{"url":wss://h.example//hunter2value}}', /Check its quotes, commas and braces/],
    ['{"a":{"url":https://h.example}} // hunter2value', /cannot have comments/],
    ['{"a":{"url":// hunter2value\n"https://h.example"}}', /cannot have comments/],
    ['{"a":{"command":"c"} /* it\'s {\'hunter2value\'} \u201cx\u201d */}', /cannot have comments/],
    ['"mcpServers": {"a": ', /Check its quotes, commas and braces/],
    ['{"servers":{"a":{"command":"c"}},"b":{}}', /"servers" needs a "command" or a "url"/],
    ['{"servers":{}}', /no server/],
    ['{"mcpServers":null}', /"mcpServers" is not an object/],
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
