// POSIX-only test suite (temp folders, paths and a spawned bun).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing paths.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

// The rule (docs/plans/agent-host-claude-sdk.md C7, section 7.1; docs/specs/session-survival.md "Usage meters stop
// using login tokens"): usage meters come only from each agent's own CLI or SDK. No code reads a user's login
// token or a browser or IDE cookie, and none calls a provider's usage endpoint with one. This test scans every
// source file under src/, scripts/ and native/ (.ts, .tsx, .js, .mjs, .cjs, Swift, C, C#, shell, PowerShell) and
// fails when one does.
//
// What it forbids:
//  - a call to the endpoints the old meters used (`api.anthropic.com/api/oauth/usage`, `chatgpt.com/backend-api`,
//    cursor.com's usage API, `claude.ai/api`) and the cookie and token names they needed (`sessionKey`,
//    `access_token`, `refresh_token`, `CLAUDE_CODE_OAUTH_TOKEN`), and the secret stores (`Bun.secrets`,
//    `find-internet-password`);
//  - the keychain reads (`security find-generic-password` with `-w`/`-g`, or outside the one file that asks only
//    whether an item EXISTS), `claudeAiOauth`, `.credentials.json` and Codex's `auth.json` outside the files that
//    only check that they exist or name them to leave them out of a copy;
//  - the old readers by name (`readClaudeToken` and the rest), and the files that held them;
//  - the core importing the Agent SDK (P12), by `import`, `import()` or `require()`: only the host bundle loads it,
//    and a short child asks it for usage;
//  - any network client at all in `src/bun/usage/` and in `src/bun/host/claude-usage.ts` (`fetch(`, `Bun.connect`,
//    `node:http`, `node:https`): the meters talk to a child process, never to a socket.
//
// Comments are removed before scanning, so a doc comment may still say what the code does not do. For TypeScript
// and JavaScript the comments are the ones the TypeScript parser finds, so a `//` or `/*` inside a string, a regex or
// a template never hides code. For the other languages only a line whose first characters are a comment marker is
// exempt, so a trailing comment is scanned as code. Nothing is exempt for being a test or a fixture: a file that
// names a forbidden thing to prove it is never read is on `ABSENCE_ALLOWLIST` with its reason, and the
// "allowlist is honest" row fails when an entry stops naming what it says it names. This file is the one exception
// (it holds the patterns themselves); its planted snippets are fed to `findViolations` as text.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import ts from "typescript";

const ROOT = path.resolve(import.meta.dir, "..", "..");
const SELF = path.relative(ROOT, import.meta.path).split(path.sep).join("/");
const SCAN_DIRS = ["src", "scripts", "native"];

interface Source {
  /** Path relative to the repository root, with forward slashes. */
  file: string;
  text: string;
}

const TS_LIKE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const SCANNED = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|swift|c|cs|sh|ps1)$/;

/** What opens a comment on a line of a non-TypeScript file. A line that starts with one is a comment line. */
function commentLinePrefixes(file: string): string[] {
  if (/\.(sh|ps1)$/.test(file)) return ["#", "<#"];
  return ["//", "/*", "*"];
}

/** Blanks every comment the TypeScript parser finds (newlines stay), so offsets and line counts do not move. */
function stripTsComments(file: string, text: string): string {
  const kind = /\.tsx$/.test(file) ? ts.ScriptKind.TSX : /\.(js|jsx|mjs|cjs)$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, kind);
  const ranges: Array<[number, number]> = [];
  const seen = new Set<number>();
  const visit = (node: ts.Node): void => {
    // A doc comment is a comment from end to end.
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) {
      ranges.push([node.pos, node.end]);
      return;
    }
    const kids = node.getChildren(sf);
    // JSX text is text, even when it starts with `//`: it shares its position with the list that holds it. Every
    // other node starts at a token boundary, where the comment ranges in front of it are exactly the comments the
    // parser skipped (comments before a doc comment included).
    const holdsJsxText = node.kind === ts.SyntaxKind.JsxText || kids[0]?.kind === ts.SyntaxKind.JsxText;
    if (!holdsJsxText && !seen.has(node.pos)) {
      seen.add(node.pos);
      // Comments on the previous token's own line are its trailing ones; the rest are this node's leading ones.
      for (const r of ts.getTrailingCommentRanges(text, node.pos) ?? []) ranges.push([r.pos, r.end]);
      for (const r of ts.getLeadingCommentRanges(text, node.pos) ?? []) ranges.push([r.pos, r.end]);
    }
    for (const kid of kids) visit(kid);
  };
  visit(sf);
  // A shebang line is not a comment to the scanner's trivia rules, but it is not code either.
  if (text.startsWith("#!")) ranges.push([0, text.indexOf("\n") === -1 ? text.length : text.indexOf("\n")]);
  let out = text;
  for (const [from, to] of ranges) out = out.slice(0, from) + out.slice(from, to).replace(/[^\n]/g, " ") + out.slice(to);
  return out;
}

function stripLineComments(file: string, text: string): string {
  const prefixes = commentLinePrefixes(file);
  return text
    .split("\n")
    .map((line) => (prefixes.some((p) => line.trimStart().startsWith(p)) ? "" : line))
    .join("\n");
}

/** The source with its comments removed. */
function stripComments(file: string, text: string): string {
  return TS_LIKE.test(file) ? stripTsComments(file, text) : stripLineComments(file, text);
}

function walk(dir: string, out: Source[], root: string): void {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git") continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      walk(full, out, root);
    } else if (SCANNED.test(name)) {
      out.push({ file: path.relative(root, full).split(path.sep).join("/"), text: readFileSync(full, "utf8") });
    }
  }
}

/** Every scanned file under `root`'s `src/`, `scripts/` and `native/`. */
function sourcesUnder(root: string): Source[] {
  const out: Source[] = [];
  for (const d of SCAN_DIRS) if (existsSync(path.join(root, d))) walk(path.join(root, d), out, root);
  return out;
}

const identifier = (name: string): RegExp => new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`);

/** Endpoints, cookies, token names and secret stores. Forbidden in every file, tests and fixtures included. */
const FORBIDDEN_CODE: Array<{ name: string; re: RegExp; /** A literal every match contains: a cheap test before the regex runs. */ quick?: string }> = [
  { name: "Anthropic OAuth usage endpoint", re: /api\.anthropic\.com\/api\/oauth/ },
  { name: "OAuth usage path", re: /oauth\/usage/ },
  { name: "ChatGPT backend call", re: /chatgpt\.com\/backend-api/ },
  { name: "ChatGPT usage endpoint", re: /wham\/usage/ },
  { name: "Cursor web API", re: /cursor\.com\/(api|dashboard|settings)/ },
  { name: "Cursor session cookie", re: /WorkosCursorSessionToken|cursorAuth\//i },
  { name: "Cursor IDE database", re: /state\.vscdb/ },
  { name: "browser cookie store", re: /cookies\.sqlite|Cookies\.binarycookies|Chrome Safe Storage|\/Default\/Cookies/i },
  { name: "Claude OAuth block", re: /claudeAiOauth/ },
  { name: "claude.ai web API", re: /claude\.ai\/api/ },
  { name: "Claude browser session key", re: /sessionKey/ },
  { name: "OAuth access token", re: identifier("access_token"), quick: "access_token" },
  { name: "OAuth refresh token", re: identifier("refresh_token"), quick: "refresh_token" },
  { name: "Claude OAuth token variable", re: /CLAUDE_CODE_OAUTH_TOKEN/ },
  { name: "Bun secret store", re: /Bun\.secrets/ },
  { name: "keychain internet password", re: /find-internet-password/ },
];

/**
 * A network client. Forbidden in `src/bun/usage/` and `src/bun/host/claude-usage.ts` outright: those files get
 * their numbers from a child process the agent's own CLI or SDK answers, and open no socket of their own.
 */
const NETWORK_CODE: Array<{ name: string; re: RegExp }> = [
  { name: "calls fetch", re: /(?<![A-Za-z0-9_$.])fetch\s*\(/ },
  { name: "opens a Bun socket", re: /Bun\s*\.\s*connect\b/ },
  { name: "imports node:http or node:https", re: /["'](node:)?https?["']/ },
];
const isUsageSource = (file: string): boolean => file.startsWith("src/bun/usage/") || file === "src/bun/host/claude-usage.ts";

/** The deleted readers. Forbidden by name everywhere, tests included. */
const FORBIDDEN_NAMES = /\b(readClaudeToken|readKeychainClaudeToken|readCodexToken|claudeCredentialsPath|fetchCursorQuota|discoverCursorCookie|parseCodexUsage)\b/;

/**
 * Files that name something on `FORBIDDEN_CODE` without reading it from an agent's login, and why. Keyed by file, then by rule name.
 * The "allowlist is honest" row fails on an entry whose file is gone or no longer names what the entry says.
 */
const ABSENCE_ALLOWLIST: Record<string, { reason: string; rules: string[] }> = {
  "src/shared/harness-mirror.ts": {
    reason: "lists the environment variable names the config mirror leaves out of a copy (it never copies credentials)",
    rules: ["Claude OAuth token variable"],
  },
  "src/shared/harness-mirror.test.ts": {
    reason: "asserts the mirror leaves those variable names out",
    rules: ["Claude OAuth token variable"],
  },
  "src/bun/harness-stacks.test.ts": {
    reason: "asserts the same excluded variable names reach the stack copy's exclude list",
    rules: ["Claude OAuth token variable"],
  },
  "src/bun/host/claude-usage.test.ts": {
    reason: "asserts the host usage file never names the Claude OAuth block (a regex over its own source)",
    rules: ["Claude OAuth block"],
  },
  "src/bun/harness-mirror.test.ts": {
    reason: "plants a login file holding the block to prove the config mirror never copies it",
    rules: ["Claude OAuth block"],
  },
  "src/bun/agent-status.test.ts": {
    reason: "plants a token in a harness's own env to prove the status probe passes the harness env through, not that anything reads it",
    rules: ["Claude OAuth token variable"],
  },
  ...Object.fromEntries(["src/bun/connections/secrets.ts", "src/bun/connections/sign-in.ts", "src/test-mcp-service.ts"].map((file) => [
    file,
    { reason: "Agetor's own sign-in to an MCP server the user connected (docs/architecture/connections.md), never an agent's login", rules: ["OAuth access token", "OAuth refresh token"] },
  ])),
  "src/bun/connections/client.ts": { reason: "sends the token of that sign-in to its server", rules: ["OAuth access token"] },
};

/** Files that may mention a credential file's name, and what they may do with it. */
const CREDENTIAL_NAME_ALLOWLIST: Record<string, string> = {
  // Login EXISTENCE only: every line that names the file is a `pathExistsNoFollow(...)` check; the file is never opened.
  "src/bun/harness-stacks.ts": "existence check",
  // The config mirror's lists of files it leaves out of a copy (it never copies credentials).
  "src/bun/harness-mirror.ts": "names to exclude from a copy",
  "src/shared/harness-mirror.ts": "names to exclude from a copy",
};

/** The one file that asks the keychain, and only whether an item exists (no `-w`, no `-g`: the secret is never printed). */
const KEYCHAIN_ALLOWLIST: Record<string, string> = { "src/bun/harness-stacks.ts": "existence-only lookup" };

const CREDENTIAL_FILE = /\.credentials\.json|\bauth\.json\b/;
/** The Agent SDK by any door: `from`, `import()`, `require()`, a bare `import`, or a subpath of the package. */
const SDK_NAME = /["']@anthropic-ai\/claude-agent-sdk(\/[^"']*)?["']/;
/** `import type { ... } from "..."`: erased at build time, so it loads nothing. */
const TYPE_IMPORT = /import\s+type\s[^;]*?;/g;

/**
 * Every violation in a set of sources, as `file: what`. A rule is a positive pattern, so a file whose raw text does
 * not match one cannot match it once the comments are gone: the parser only runs for a file that already matched.
 */
function findViolations(sources: Source[]): string[] {
  const found: string[] = [];
  for (const { file, text } of sources) {
    if (file === SELF) continue;
    const memo = scanned.get(file);
    if (memo && memo.text === text) {
      found.push(...memo.found);
      continue;
    }
    const mine = scanFile(file, text);
    scanned.set(file, { text, found: mine });
    found.push(...mine);
  }
  return found;
}

/** The planted-copy rows re-scan the whole tree, so each file's findings are kept (keyed by its exact text). */
const scanned = new Map<string, { text: string; found: string[] }>();

function scanFile(file: string, text: string): string[] {
  const found: string[] = [];
  let code: string | undefined;
  /** `re` hits the code (comments removed). */
  const hits = (re: RegExp, quick?: string): boolean => {
    if (!(quick === undefined ? re.test(text) : text.includes(quick))) return false;
    code ??= stripComments(file, text);
    return re.test(code);
  };
  const allowed = ABSENCE_ALLOWLIST[file]?.rules ?? [];

  if (hits(FORBIDDEN_NAMES)) found.push(`${file}: names a deleted token or cookie reader`);
  for (const rule of FORBIDDEN_CODE) if (!allowed.includes(rule.name) && hits(rule.re, rule.quick)) found.push(`${file}: ${rule.name}`);
  if (isUsageSource(file)) for (const rule of NETWORK_CODE) if (hits(rule.re)) found.push(`${file}: ${rule.name}`);

  // P12: the core never loads the SDK. Only the host bundle's own files do. Tests, scripts and spikes are not the
  // core's bundle, so they may load it.
  if (file.startsWith("src/") && !file.startsWith("src/bun/host/") && !/\.test\.tsx?$/.test(file) && SDK_NAME.test(text)) {
    code ??= stripComments(file, text);
    if (SDK_NAME.test(code.replace(TYPE_IMPORT, ""))) found.push(`${file}: imports the Agent SDK outside the host`);
  }

  // The keychain and credential-file rules are for code that runs: a test names them to plant them.
  if (/\.test\.tsx?$/.test(file)) return found;
  if (hits(/find-generic-password/)) {
    code ??= stripComments(file, text);
    if (!KEYCHAIN_ALLOWLIST[file]) found.push(`${file}: asks the keychain for an item`);
    else if (/["'`]-[wgG]["'`]/.test(code)) found.push(`${file}: reads a keychain secret (-w or -g)`);
  }
  if (hits(CREDENTIAL_FILE)) {
    code ??= stripComments(file, text);
    if (!CREDENTIAL_NAME_ALLOWLIST[file]) found.push(`${file}: names a credential file`);
    else if (file === "src/bun/harness-stacks.ts") {
      for (const line of code.split("\n")) {
        if (CREDENTIAL_FILE.test(line) && !line.includes("pathExistsNoFollow(")) found.push(`${file}: reads a credential file (${line.trim()})`);
      }
    }
  }
  return found;
}

const REMOVED_FILES = ["src/bun/usage/cursor-usage.ts", "src/bun/usage/cursor-usage.test.ts", "src/bun/usage/creds.ts", "src/bun/usage/creds.test.ts"];

const sources = sourcesUnder(ROOT);

describe.skipIf(AGETOR_WINDOWS_SKIP)("usage meters read no login token and no cookie", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("the scan covers the tree it claims to (not an empty directory)", () => {
    expect(sources.length).toBeGreaterThan(300);
    const files = sources.map((s) => s.file);
    for (const must of ["src/bun/usage/claude-usage.ts", "src/bun/usage/codex-usage.ts", "src/bun/usage/poller.ts", "src/bun/harness-stacks.ts", "src/bun/host/claude-usage.ts"]) {
      expect(files).toContain(must);
    }
    // scripts/ and native Swift are part of the tree the rules cover.
    expect(files.some((f) => f.startsWith("scripts/") && f.endsWith(".ts"))).toBe(true);
    expect(files.some((f) => f.startsWith("native/") && f.endsWith(".swift"))).toBe(true);
    // Fixtures are scanned like any other file.
    expect(files).toContain("src/bun/usage/fixtures/fake-usage-claude.ts");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the absence allowlist is honest: each file exists and still names what its entry says", () => {
    expect(Object.keys(ABSENCE_ALLOWLIST).length).toBeGreaterThan(0);
    for (const [file, entry] of Object.entries(ABSENCE_ALLOWLIST)) {
      const src = sources.find((s) => s.file === file);
      expect(src).toBeDefined();
      expect(entry.reason.length).toBeGreaterThan(10);
      const code = stripComments(file, src?.text ?? "");
      for (const rule of entry.rules) {
        const re = FORBIDDEN_CODE.find((r) => r.name === rule)?.re;
        expect(re).toBeDefined();
        expect(re?.test(code)).toBe(true);
      }
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("no production source reads a token or cookie, or calls a usage endpoint with one", () => {
    expect(findViolations(sources)).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the Cursor meter and the token readers are gone", () => {
    for (const gone of REMOVED_FILES) expect(existsSync(path.join(ROOT, gone))).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the allowlisted files still do only what the allowlist says", () => {
    const stacks = sources.find((s) => s.file === "src/bun/harness-stacks.ts");
    const code = stripComments("src/bun/harness-stacks.ts", stacks?.text ?? "");
    // The existence checks are really there (a rename would make the allowlist rule vacuous).
    expect(code).toContain('find-generic-password", "-s"');
    expect(code).toMatch(/pathExistsNoFollow\(path\.join\([^\n]*"\.credentials\.json"\)\)/);
    expect(code).toMatch(/pathExistsNoFollow\(path\.join\([^\n]*"auth\.json"\)\)/);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the usage readers get their numbers from the agent's own CLI or SDK, in the planned order", () => {
    const claude = stripComments("x.ts", sources.find((s) => s.file === "src/bun/usage/claude-usage.ts")?.text ?? "");
    const codex = stripComments("x.ts", sources.find((s) => s.file === "src/bun/usage/codex-usage.ts")?.text ?? "");
    expect(claude.indexOf("readViaSdk(harness)")).toBeGreaterThan(-1);
    expect(claude.indexOf("readViaSdk(harness)")).toBeLessThan(claude.indexOf("readViaCache(harness)"));
    expect(codex.indexOf("readViaAppServer(harness)")).toBeGreaterThan(-1);
    expect(codex.indexOf("readViaAppServer(harness)")).toBeLessThan(codex.indexOf("readViaSessionFiles(harness)"));
    expect(codex).toContain("account/rateLimits/read");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("the guard goes red when a reader comes back (planted copies)", () => {
  const planted = mkdtempSync(path.join(tmpdir(), "usage-sources-plant-"));
  afterAll(() => rmSync(planted, { recursive: true, force: true }));

  /** The real tree's sources plus one planted file, as `findViolations` would see them. */
  function withPlant(file: string, text: string): string[] {
    return findViolations([...sources, { file, text }]);
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("the unmodified tree is clean (the baseline for the rows below)", () => {
    expect(findViolations(sources)).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a keychain read of the Claude token", () => {
    const hits = withPlant(
      "src/bun/usage/keychain.ts",
      'export const t = coreSpawn(["security", "find-generic-password", "-s", "Claude Code-credentials", "-w"]);',
    );
    expect(hits).toContain("src/bun/usage/keychain.ts: asks the keychain for an item");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("-w added to the one existence-only lookup", () => {
    const stacks = sources.find((s) => s.file === "src/bun/harness-stacks.ts");
    const tampered = (stacks?.text ?? "").replace('"find-generic-password", "-s", service]', '"find-generic-password", "-s", service, "-w"]');
    expect(tampered).not.toBe(stacks?.text);
    const hits = findViolations([...sources.filter((s) => s.file !== "src/bun/harness-stacks.ts"), { file: "src/bun/harness-stacks.ts", text: tampered }]);
    expect(hits).toContain("src/bun/harness-stacks.ts: reads a keychain secret (-w or -g)");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the Claude usage endpoint", () => {
    expect(withPlant("src/bun/usage/x.ts", 'await fetch("https://api.anthropic.com/api/oauth/usage", { headers });')).toContain(
      "src/bun/usage/x.ts: Anthropic OAuth usage endpoint",
    );
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a read of .credentials.json token fields", () => {
    const hits = withPlant("src/bun/usage/x.ts", 'const c = JSON.parse(readFileSync(path.join(dir, ".credentials.json"), "utf8")); const t = c.claudeAiOauth.accessToken;');
    expect(hits).toContain("src/bun/usage/x.ts: names a credential file");
    expect(hits).toContain("src/bun/usage/x.ts: Claude OAuth block");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a read of Codex's auth.json, and the ChatGPT call", () => {
    const hits = withPlant(
      "src/bun/usage/x.ts",
      'const a = JSON.parse(readFileSync(path.join(home, "auth.json"), "utf8")); fetch("https://chatgpt.com/backend-api/wham/usage");',
    );
    expect(hits).toContain("src/bun/usage/x.ts: names a credential file");
    expect(hits).toContain("src/bun/usage/x.ts: ChatGPT backend call");
    expect(hits).toContain("src/bun/usage/x.ts: ChatGPT usage endpoint");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a Cursor cookie and the web API", () => {
    const hits = withPlant("src/bun/usage/x.ts", 'const c = "WorkosCursorSessionToken=" + v; fetch("https://cursor.com/api/usage");');
    expect(hits).toContain("src/bun/usage/x.ts: Cursor session cookie");
    expect(hits).toContain("src/bun/usage/x.ts: Cursor web API");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a deleted reader's name, even inside a test", () => {
    expect(withPlant("src/bun/usage/x.test.ts", "import { readClaudeToken } from './creds.ts';")).toContain(
      "src/bun/usage/x.test.ts: names a deleted token or cookie reader",
    );
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the core importing the Agent SDK, but not a type import or the host", () => {
    expect(withPlant("src/bun/usage/x.ts", 'import { query } from "@anthropic-ai/claude-agent-sdk";')).toContain(
      "src/bun/usage/x.ts: imports the Agent SDK outside the host",
    );
    expect(withPlant("src/bun/x.ts", 'const sdk = await import("@anthropic-ai/claude-agent-sdk");')).toContain(
      "src/bun/x.ts: imports the Agent SDK outside the host",
    );
    expect(withPlant("src/bun/usage/x.ts", 'import type { Query } from "@anthropic-ai/claude-agent-sdk";')).toEqual([]);
    expect(withPlant("src/bun/host/y.ts", 'import { query } from "@anthropic-ai/claude-agent-sdk";')).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a comment that names what the code does not do is fine", () => {
    expect(withPlant("src/bun/usage/x.ts", "// never reads .credentials.json or calls api.anthropic.com/api/oauth/usage\nexport const a = 1;")).toEqual([]);
  });

  // The guard's own blind spots. Each snippet is the evasion; each row expects the finding.
  test.skipIf(AGETOR_WINDOWS_SKIP)("a `//` inside a string does not hide the endpoint that follows it", () => {
    const hits = withPlant("src/bun/x.ts", 'const sep = "//"; await fetch("https://api.anthropic.com/api/oauth/usage");');
    expect(hits).toContain("src/bun/x.ts: Anthropic OAuth usage endpoint");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a `/*` in a string, with a `*/` later, does not hide what is between them", () => {
    const hits = withPlant("src/bun/x.ts", 'const d = "dir/*";\nawait fetch("https://api.anthropic.com/api/oauth/usage");\nconst e = "*/";');
    expect(hits).toContain("src/bun/x.ts: Anthropic OAuth usage endpoint");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a regex ending in `//` and a template's text do not hide code after them", () => {
    expect(withPlant("src/bun/x.ts", 'const r = /https?:\\/\\//; fetch("https://api.anthropic.com/api/oauth/usage");')).toContain(
      "src/bun/x.ts: Anthropic OAuth usage endpoint",
    );
    expect(withPlant("src/bun/x.ts", "const t = `a // ${await Bun.secrets.get({ service: 's', name: 'n' })} /* b`;")).toContain("src/bun/x.ts: Bun secret store");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("code after a real trailing comment is scanned; the comment itself is not", () => {
    expect(withPlant("src/bun/x.ts", "const a = 1; /* note */ const b = process.env.CLAUDE_CODE_OAUTH_TOKEN;")).toContain("src/bun/x.ts: Claude OAuth token variable");
    expect(withPlant("src/bun/x.ts", "const a = 1; // never reads CLAUDE_CODE_OAUTH_TOKEN\n/* nor sessionKey */\n/** nor Bun.secrets */ export const b = 2;")).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("each new forbidden name is found, in production code and in a test or fixture alike", () => {
    const cases: Array<[string, string]> = [
      ["Bun secret store", "const v = await Bun.secrets.get({ service: 'a', name: 'b' });"],
      ["keychain internet password", 'coreSpawn(["security", "find-internet-password", "-s", "claude.ai"]);'],
      ["Claude OAuth token variable", "const t = process.env.CLAUDE_CODE_OAUTH_TOKEN;"],
      ["claude.ai web API", 'const u = "https://claude.ai/api/organizations";'],
      ["Claude browser session key", "const c = `sessionKey=${k}`;"],
      ["OAuth access token", "const t = body.access_token;"],
      ["OAuth refresh token", "const t = body.refresh_token;"],
    ];
    for (const [rule] of cases) expect(FORBIDDEN_CODE.map((r) => r.name)).toContain(rule);
    for (const [rule, snippet] of cases) {
      for (const file of ["src/bun/x.ts", "src/bun/x.test.ts", "src/bun/fixtures/x.ts", "scripts/x.ts", "src/bun/x.mjs"]) {
        expect(withPlant(file, snippet)).toContain(`${file}: ${rule}`);
      }
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a name that only contains a forbidden one is not a hit (personal_access_tokens)", () => {
    expect(withPlant("src/bun/x.ts", 'const u = "https://gitlab.com/-/user_settings/personal_access_tokens";')).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a fixture is not exempt, and only the allowlist exempts a file", () => {
    expect(withPlant("src/bun/usage/fixtures/fake.ts", 'fetch("https://chatgpt.com/backend-api/wham/usage");')).toContain(
      "src/bun/usage/fixtures/fake.ts: ChatGPT backend call",
    );
    expect(withPlant("src/bun/y.test.ts", 'const u = "https://api.anthropic.com/api/oauth/usage";')).toContain("src/bun/y.test.ts: Anthropic OAuth usage endpoint");
    const allowed = Object.keys(ABSENCE_ALLOWLIST)[0] ?? "";
    expect(allowed).not.toBe("");
    const rule = ABSENCE_ALLOWLIST[allowed]?.rules[0] ?? "";
    const re = FORBIDDEN_CODE.find((r) => r.name === rule)?.re;
    // The allowlisted file passes for its own rule only.
    expect(findViolations([{ file: allowed, text: "const t = process.env.CLAUDE_CODE_OAUTH_TOKEN;" }])).toEqual([]);
    expect(re).toBeDefined();
    expect(findViolations([{ file: allowed, text: "const t = body.access_token;" }])).toEqual([`${allowed}: OAuth access token`]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("scripts, .js and .mjs files are scanned", () => {
    expect(withPlant("scripts/x.ts", 'fetch("https://api.anthropic.com/api/oauth/usage");')).toContain("scripts/x.ts: Anthropic OAuth usage endpoint");
    expect(withPlant("scripts/x.mjs", 'await fetch("https://api.anthropic.com/api/oauth/usage");')).toContain("scripts/x.mjs: Anthropic OAuth usage endpoint");
    expect(withPlant("src/bun/x.js", 'const sep = "//"; fetch("https://chatgpt.com/backend-api/wham/usage");')).toContain("src/bun/x.js: ChatGPT backend call");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("native Swift is scanned: a keychain read and a cookie store, and a `//` URL is not a comment", () => {
    const swift = [
      'let url = URL(string: "https://claude.ai/api/organizations")!',
      'let p = Process(); p.arguments = ["find-internet-password", "-s", "claude.ai", "-w"]',
      '// let ok = "api.anthropic.com/api/oauth/usage"',
    ].join("\n");
    const hits = withPlant("native/x/main.swift", swift);
    expect(hits).toContain("native/x/main.swift: claude.ai web API");
    expect(hits).toContain("native/x/main.swift: keychain internet password");
    expect(hits).not.toContain("native/x/main.swift: Anthropic OAuth usage endpoint");
    expect(withPlant("native/x/main.swift", 'let u = "https://x.test"; let c = "Cookies.binarycookies"')).toContain("native/x/main.swift: browser cookie store");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the usage readers open no socket: fetch, Bun.connect, node:http and node:https", () => {
    for (const file of ["src/bun/usage/x.ts", "src/bun/usage/fixtures/x.ts", "src/bun/usage/x.test.ts", "src/bun/host/claude-usage.ts"]) {
      const plant = (text: string): string[] => findViolations([...sources.filter((s) => s.file !== file), { file, text }]);
      expect(plant('const r = await fetch("http://localhost:1/x");')).toContain(`${file}: calls fetch`);
      expect(plant('const s = await Bun.connect({ hostname: "h", port: 1, socket: {} });')).toContain(`${file}: opens a Bun socket`);
      expect(plant('import http from "node:http";')).toContain(`${file}: imports node:http or node:https`);
      expect(plant('import { request } from "https";')).toContain(`${file}: imports node:http or node:https`);
      expect(plant('const h = require("node:https");')).toContain(`${file}: imports node:http or node:https`);
    }
    // Outside those two places a fetch or a socket is the rest of the core's business.
    expect(withPlant("src/bun/other.ts", 'await fetch("http://localhost:1/x"); import http from "node:http";')).toEqual([]);
    // A method named fetch, and a comment, are not a call to the global.
    expect(withPlant("src/bun/usage/x.ts", "const q = await quotaCache.fetch(id); // fetch(x) is not used\n")).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("require() of the Agent SDK, a bare import and a subpath are caught outside the host", () => {
    for (const snippet of [
      'const sdk = require("@anthropic-ai/claude-agent-sdk");',
      'import "@anthropic-ai/claude-agent-sdk";',
      'const m = await import("@anthropic-ai/claude-agent-sdk/sdk");',
      "const sdk = require('@anthropic-ai/claude-agent-sdk');",
    ]) {
      expect(withPlant("src/bun/x.ts", snippet)).toContain("src/bun/x.ts: imports the Agent SDK outside the host");
    }
    expect(withPlant("src/bun/host/x.ts", 'const sdk = require("@anthropic-ai/claude-agent-sdk");')).toEqual([]);
    expect(withPlant("src/bun/x.ts", '// const sdk = require("@anthropic-ai/claude-agent-sdk");')).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a planted file on disk is found by the same walk the real scan uses", () => {
    mkdirSync(path.join(planted, "src", "bun", "usage"), { recursive: true });
    writeFileSync(path.join(planted, "src", "bun", "usage", "creds.ts"), 'export async function readClaudeToken() { return null; }\n');
    const hits = findViolations(sourcesUnder(planted));
    expect(hits).toEqual(["src/bun/usage/creds.ts: names a deleted token or cookie reader"]);
  });
});
