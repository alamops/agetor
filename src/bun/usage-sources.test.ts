// POSIX-only test suite (temp folders, paths and a spawned bun).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing paths.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

// The rule (docs/plans/agent-host-claude-sdk.md C7, section 7.1; docs/specs/session-survival.md "Usage meters stop
// using login tokens"): usage meters come only from each agent's own CLI or SDK. No code reads a user's login
// token or a browser or IDE cookie, and none calls a provider's usage endpoint with one. This test scans every
// production source file under src/ and fails when one does.
//
// What it forbids:
//  - a call to the endpoints the old meters used (`api.anthropic.com/api/oauth/usage`, `chatgpt.com/backend-api`,
//    cursor.com's usage API) and the cookie and token names they needed;
//  - the keychain reads (`security find-generic-password` with `-w`/`-g`, or outside the one file that asks only
//    whether an item EXISTS), `claudeAiOauth`, `.credentials.json` and Codex's `auth.json` outside the files that
//    only check that they exist or name them to leave them out of a copy;
//  - the old readers by name (`readClaudeToken` and the rest), and the files that held them;
//  - the core importing the Agent SDK (P12): only the host bundle loads it, and a short child asks it for usage.
//
// Comments are stripped before scanning, so a doc comment may still say what the code does not do. Tests and
// fixtures are not scanned for the endpoint and file rules (a test may plant a token to prove it is never read);
// the identifier rule covers them too, so a deleted reader cannot come back through a test helper.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const SRC = path.resolve(import.meta.dir, "..");
const SELF = path.relative(SRC, import.meta.path);

interface Source {
  /** Path relative to `src/`, with forward slashes. */
  file: string;
  text: string;
}

/** Drops block and line comments (a `//` preceded by `:` is kept, so URLs survive). */
function stripComments(src: string): string {
  const hit = stripped.get(src);
  if (hit !== undefined) return hit;
  const out = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  stripped.set(src, out);
  return out;
}
/** The planted-copy rows re-scan the whole tree, so each file is stripped once. */
const stripped = new Map<string, string>();

function walk(dir: string, out: Source[], root: string): void {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git") continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      walk(full, out, root);
    } else if (/\.(ts|tsx)$/.test(name)) {
      out.push({ file: path.relative(root, full).split(path.sep).join("/"), text: readFileSync(full, "utf8") });
    }
  }
}

function sourcesUnder(root: string): Source[] {
  const out: Source[] = [];
  walk(root, out, root);
  return out;
}

const isTestFile = (file: string): boolean => /\.test\.tsx?$/.test(file) || /(^|\/)fixtures\//.test(file);

/** Endpoints, cookies and token names the old meters needed. Forbidden in every production file. */
const FORBIDDEN_CODE: Array<{ name: string; re: RegExp }> = [
  { name: "Anthropic OAuth usage endpoint", re: /api\.anthropic\.com\/api\/oauth/ },
  { name: "OAuth usage path", re: /oauth\/usage/ },
  { name: "ChatGPT backend call", re: /chatgpt\.com\/backend-api/ },
  { name: "ChatGPT usage endpoint", re: /wham\/usage/ },
  { name: "Cursor web API", re: /cursor\.com\/(api|dashboard|settings)/ },
  { name: "Cursor session cookie", re: /WorkosCursorSessionToken|cursorAuth\//i },
  { name: "Cursor IDE database", re: /state\.vscdb/ },
  { name: "browser cookie store", re: /cookies\.sqlite|Cookies\.binarycookies|Chrome Safe Storage|\/Default\/Cookies/i },
  { name: "Claude OAuth block", re: /claudeAiOauth/ },
];

/** The deleted readers. Forbidden by name everywhere under src/, tests included. */
const FORBIDDEN_NAMES = /\b(readClaudeToken|readKeychainClaudeToken|readCodexToken|claudeCredentialsPath|fetchCursorQuota|discoverCursorCookie|parseCodexUsage)\b/;

/** Files that may mention a credential file's name, and what they may do with it. */
const CREDENTIAL_NAME_ALLOWLIST: Record<string, string> = {
  // Login EXISTENCE only: every line that names the file is a `pathExistsNoFollow(...)` check; the file is never opened.
  "bun/harness-stacks.ts": "existence check",
  // The config mirror's lists of files it leaves out of a copy (it never copies credentials).
  "bun/harness-mirror.ts": "names to exclude from a copy",
  "shared/harness-mirror.ts": "names to exclude from a copy",
};

/** The one file that asks the keychain, and only whether an item exists (no `-w`, no `-g`: the secret is never printed). */
const KEYCHAIN_ALLOWLIST: Record<string, string> = { "bun/harness-stacks.ts": "existence-only lookup" };

const CREDENTIAL_FILE = /\.credentials\.json|\bauth\.json\b/;
const SDK_IMPORT = /from\s+["']@anthropic-ai\/claude-agent-sdk["']|import\(\s*["']@anthropic-ai\/claude-agent-sdk["']\s*\)/;
/** `import type { ... } from "..."`: erased at build time, so it loads nothing. */
const TYPE_IMPORT = /import\s+type\s[^;]*?;/g;

/** Every violation in a set of sources, as `file: what`. Exported shape for the planted-copy test below. */
function findViolations(sources: Source[]): string[] {
  const found: string[] = [];
  for (const { file, text } of sources) {
    if (file === SELF) continue;
    if (FORBIDDEN_NAMES.test(stripComments(text))) found.push(`${file}: names a deleted token or cookie reader`);
    if (isTestFile(file)) continue;
    const code = stripComments(text);
    for (const rule of FORBIDDEN_CODE) if (rule.re.test(code)) found.push(`${file}: ${rule.name}`);

    if (code.includes("find-generic-password")) {
      if (!KEYCHAIN_ALLOWLIST[file]) found.push(`${file}: asks the keychain for an item`);
      else if (/["'`]-[wgG]["'`]/.test(code)) found.push(`${file}: reads a keychain secret (-w or -g)`);
    }
    if (CREDENTIAL_FILE.test(code)) {
      if (!CREDENTIAL_NAME_ALLOWLIST[file]) found.push(`${file}: names a credential file`);
      else if (file === "bun/harness-stacks.ts") {
        for (const line of code.split("\n")) {
          if (CREDENTIAL_FILE.test(line) && !line.includes("pathExistsNoFollow(")) found.push(`${file}: reads a credential file (${line.trim()})`);
        }
      }
    }
    // P12: the core never loads the SDK. Only the host bundle's own files do.
    if (SDK_IMPORT.test(code.replace(TYPE_IMPORT, "")) && !file.startsWith("bun/host/")) found.push(`${file}: imports the Agent SDK outside the host`);
  }
  return found;
}

const REMOVED_FILES = ["bun/usage/cursor-usage.ts", "bun/usage/cursor-usage.test.ts", "bun/usage/creds.ts", "bun/usage/creds.test.ts"];

const sources = sourcesUnder(SRC);

describe.skipIf(AGETOR_WINDOWS_SKIP)("usage meters read no login token and no cookie", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("the scan covers the tree it claims to (not an empty directory)", () => {
    expect(sources.length).toBeGreaterThan(300);
    for (const must of ["bun/usage/claude-usage.ts", "bun/usage/codex-usage.ts", "bun/usage/poller.ts", "bun/harness-stacks.ts", "bun/host/claude-usage.ts"]) {
      expect(sources.map((s) => s.file)).toContain(must);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("no production source reads a token or cookie, or calls a usage endpoint with one", () => {
    expect(findViolations(sources)).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the Cursor meter and the token readers are gone", () => {
    for (const gone of REMOVED_FILES) expect(existsSync(path.join(SRC, gone))).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the allowlisted files still do only what the allowlist says", () => {
    const stacks = sources.find((s) => s.file === "bun/harness-stacks.ts");
    const code = stripComments(stacks?.text ?? "");
    // The existence checks are really there (a rename would make the allowlist rule vacuous).
    expect(code).toContain('find-generic-password", "-s"');
    expect(code).toMatch(/pathExistsNoFollow\(path\.join\([^\n]*"\.credentials\.json"\)\)/);
    expect(code).toMatch(/pathExistsNoFollow\(path\.join\([^\n]*"auth\.json"\)\)/);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the usage readers get their numbers from the agent's own CLI or SDK, in the planned order", () => {
    const claude = stripComments(sources.find((s) => s.file === "bun/usage/claude-usage.ts")?.text ?? "");
    const codex = stripComments(sources.find((s) => s.file === "bun/usage/codex-usage.ts")?.text ?? "");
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
      "bun/usage/keychain.ts",
      'export const t = coreSpawn(["security", "find-generic-password", "-s", "Claude Code-credentials", "-w"]);',
    );
    expect(hits).toContain("bun/usage/keychain.ts: asks the keychain for an item");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("-w added to the one existence-only lookup", () => {
    const stacks = sources.find((s) => s.file === "bun/harness-stacks.ts");
    const tampered = (stacks?.text ?? "").replace('"find-generic-password", "-s", service]', '"find-generic-password", "-s", service, "-w"]');
    expect(tampered).not.toBe(stacks?.text);
    const hits = findViolations([...sources.filter((s) => s.file !== "bun/harness-stacks.ts"), { file: "bun/harness-stacks.ts", text: tampered }]);
    expect(hits).toContain("bun/harness-stacks.ts: reads a keychain secret (-w or -g)");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the Claude usage endpoint", () => {
    expect(withPlant("bun/usage/x.ts", 'await fetch("https://api.anthropic.com/api/oauth/usage", { headers });')).toContain(
      "bun/usage/x.ts: Anthropic OAuth usage endpoint",
    );
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a read of .credentials.json token fields", () => {
    const hits = withPlant("bun/usage/x.ts", 'const c = JSON.parse(readFileSync(path.join(dir, ".credentials.json"), "utf8")); const t = c.claudeAiOauth.accessToken;');
    expect(hits).toContain("bun/usage/x.ts: names a credential file");
    expect(hits).toContain("bun/usage/x.ts: Claude OAuth block");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a read of Codex's auth.json, and the ChatGPT call", () => {
    const hits = withPlant(
      "bun/usage/x.ts",
      'const a = JSON.parse(readFileSync(path.join(home, "auth.json"), "utf8")); fetch("https://chatgpt.com/backend-api/wham/usage");',
    );
    expect(hits).toContain("bun/usage/x.ts: names a credential file");
    expect(hits).toContain("bun/usage/x.ts: ChatGPT backend call");
    expect(hits).toContain("bun/usage/x.ts: ChatGPT usage endpoint");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a Cursor cookie and the web API", () => {
    const hits = withPlant("bun/usage/x.ts", 'const c = "WorkosCursorSessionToken=" + v; fetch("https://cursor.com/api/usage");');
    expect(hits).toContain("bun/usage/x.ts: Cursor session cookie");
    expect(hits).toContain("bun/usage/x.ts: Cursor web API");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a deleted reader's name, even inside a test", () => {
    expect(withPlant("bun/usage/x.test.ts", "import { readClaudeToken } from './creds.ts';")).toContain(
      "bun/usage/x.test.ts: names a deleted token or cookie reader",
    );
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the core importing the Agent SDK, but not a type import or the host", () => {
    expect(withPlant("bun/usage/x.ts", 'import { query } from "@anthropic-ai/claude-agent-sdk";')).toContain(
      "bun/usage/x.ts: imports the Agent SDK outside the host",
    );
    expect(withPlant("bun/x.ts", 'const sdk = await import("@anthropic-ai/claude-agent-sdk");')).toContain(
      "bun/x.ts: imports the Agent SDK outside the host",
    );
    expect(withPlant("bun/usage/x.ts", 'import type { Query } from "@anthropic-ai/claude-agent-sdk";')).toEqual([]);
    expect(withPlant("bun/host/y.ts", 'import { query } from "@anthropic-ai/claude-agent-sdk";')).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a comment that names what the code does not do is fine", () => {
    expect(withPlant("bun/usage/x.ts", "// never reads .credentials.json or calls api.anthropic.com/api/oauth/usage\nexport const a = 1;")).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a planted file on disk is found by the same walk the real scan uses", () => {
    mkdirSync(path.join(planted, "bun", "usage"), { recursive: true });
    writeFileSync(path.join(planted, "bun", "usage", "creds.ts"), 'export async function readClaudeToken() { return null; }\n');
    const hits = findViolations(sourcesUnder(planted));
    expect(hits).toEqual(["bun/usage/creds.ts: names a deleted token or cookie reader"]);
  });
});
