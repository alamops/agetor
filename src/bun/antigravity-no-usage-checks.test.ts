// POSIX-only test suite (shell/tmux/ssh stubs and macOS paths).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

// Pins the boundary in docs/architecture/harness-antigravity.md: agetor reaches
// Antigravity only through the unmodified `agy` binary (its ACP server, and
// `agy usage --json` / `agy models`). Usage is read in one module, only on
// demand. Never a Google endpoint, a quota or tier ACP method, an internal
// flag, a harness stack or a limit signal.
//
// Static and shared-module checks only: importing the usage poller would
// open the db.ts singleton, and the rules are about what exists in the source.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { HARNESS_STACK_KINDS, USAGE_ON_DEMAND_KINDS, USAGE_SUPPORTED_KINDS } from "../shared/types.ts";
import { classifyHarnessLimitSignal } from "../shared/harness-limits.ts";
import { AGY_INTERNAL_FLAGS } from "../shared/antigravity-gate.ts";

const SRC = path.resolve(import.meta.dir, "..");
const USAGE_DIR = path.join(SRC, "bun", "usage");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "node_modules" || name === "fixtures") continue;
      out.push(...sourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

/** Drops block and line comments (a `//` preceded by `:` is kept, so URLs survive). */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const codeOf = (file: string): string => stripComments(readFileSync(file, "utf8"));
const rel = (file: string): string => path.relative(SRC, file);

/** A top-level function's text, from its `function` line to its closing brace. */
function functionSource(code: string, name: string): string {
  const start = code.indexOf(`function ${name}(`);
  if (start < 0) return "";
  const end = code.indexOf("\n}\n", start);
  return end < 0 ? "" : code.slice(start, end + 3);
}

const DRIVER = path.join(SRC, "bun", "antigravity-acp.ts");
const EVENTS = path.join(SRC, "bun", "antigravity-events.ts");
const TRANSPORT = path.join(SRC, "bun", "acp-host-transport.ts");
const HOST_DIR = path.join(SRC, "bun", "host");
const READER = path.join(USAGE_DIR, "antigravity-usage.ts");

describe.skipIf(AGETOR_WINDOWS_SKIP)("antigravity: usage is read only through agy, only on demand", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("antigravity is usage-supported and on-demand", () => {
    expect((USAGE_SUPPORTED_KINDS as readonly string[]).includes("antigravity")).toBe(true);
    expect([...USAGE_ON_DEMAND_KINDS]).toEqual(["antigravity"]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("under usage/, only the reader and the poller's registry entry name antigravity", () => {
    const named = /antigravity|\bagy\b/i;
    const files = sourceFiles(USAGE_DIR);
    // Positive control: the reader is there and names it.
    expect(files).toContain(READER);
    expect(named.test(codeOf(READER))).toBe(true);
    for (const file of files) {
      if (file === READER) continue;
      const lines = codeOf(file).split("\n").map((l) => l.trim()).filter((l) => named.test(l));
      expect({ file: rel(file), lines }).toEqual({
        file: rel(file),
        lines: path.basename(file) === "poller.ts"
          ? ['import { fetchAntigravityQuota } from "./antigravity-usage.ts";', "antigravity: fetchAntigravityQuota,"]
          : [],
      });
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("only the reader runs `usage --json`, and only the poller calls the reader", () => {
    const files = sourceFiles(SRC);
    const argv = /["']usage["']\s*,\s*["']--json["']/;
    expect(files.filter((f) => argv.test(codeOf(f))).map(rel)).toEqual([rel(READER)]);
    expect(files.filter((f) => codeOf(f).includes("fetchAntigravityQuota")).map(rel).sort()).toEqual(
      [rel(READER), rel(path.join(USAGE_DIR, "poller.ts"))].sort(),
    );
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the background sweep never calls the antigravity provider", () => {
    const sweep = functionSource(codeOf(path.join(USAGE_DIR, "poller.ts")), "pollAllUsage");
    expect(sweep.length).toBeGreaterThan(100);
    // The one list it iterates leaves the on-demand kinds out.
    expect(sweep).toMatch(/\.filter\([\s\S]*?!USAGE_ON_DEMAND_KINDS\.has\(h\.kind\)/);
    expect(sweep.match(/harnesses\.list\(\)/g)).toHaveLength(1);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("antigravity: what stays banned", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("antigravity is not a harness-stack kind (no limit cooldowns or limit retries)", () => {
    expect((HARNESS_STACK_KINDS as readonly string[]).includes("antigravity")).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the limit classifier never reports a signal for antigravity", () => {
    const text = "You've hit your usage limit. Quota exceeded, resets at 5pm. RESOURCE_EXHAUSTED (429)";
    expect(classifyHarnessLimitSignal("antigravity", { text })).toBeNull();
    expect(classifyHarnessLimitSignal("antigravity", { text, code: "rate_limit_error" })).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("no source file calls a Google quota or usage endpoint", () => {
    // The Cloud Code endpoints Antigravity's quota tooling uses. agetor talks
    // to Antigravity only through the `agy` binary.
    const forbidden = /fetchAvailableModels|retrieveUserQuota|loadCodeAssist|cloudcode-pa\.googleapis|daily-cloudcode/i;
    const hits = sourceFiles(SRC).filter((f) => forbidden.test(readFileSync(f, "utf8")));
    expect(hits.map(rel)).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the ACP driver has no quota, usage or tier method", () => {
    const list = /ALLOWED_OUTGOING_METHODS[\s\S]*?\]\)/.exec(codeOf(DRIVER))?.[0] ?? "";
    expect(list).toContain("session/prompt");
    expect(list).not.toMatch(/tier|quota|usage/i);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the driver reads `_meta` only for the tier name", () => {
    const code = codeOf(DRIVER);
    const reader = functionSource(code, "tierNameOf");
    const read = /_meta|\.tier\b|\["tier"\]/;
    expect(reader).toMatch(read);
    expect(code.replace(reader, "")).not.toMatch(read);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("neither the driver nor the reader spells an internal flag or uses the system prompt extension", () => {
    for (const file of [DRIVER, READER, EVENTS, TRANSPORT]) {
      const code = codeOf(file);
      // Internal flags are only ever imported for the denylist, never spelled.
      for (const flag of AGY_INTERNAL_FLAGS) expect(code).not.toContain(flag);
      expect(code).not.toMatch(/systemPrompt/);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the code that runs agy over a host (the transport and everything under host/) spells no internal flag and no Google endpoint", () => {
    const files = [TRANSPORT, ...sourceFiles(HOST_DIR)];
    // Positive control: the scan reaches the host's own files, not an empty folder.
    expect(files.map(rel)).toContain(rel(path.join(HOST_DIR, "acp-mode.ts")));
    expect(files.length).toBeGreaterThan(10);
    const google = /fetchAvailableModels|retrieveUserQuota|loadCodeAssist|cloudcode-pa\.googleapis|daily-cloudcode/i;
    for (const file of files) {
      const code = codeOf(file);
      for (const flag of AGY_INTERNAL_FLAGS) expect({ file: rel(file), flag, found: code.includes(flag) }).toEqual({ file: rel(file), flag, found: false });
      expect({ file: rel(file), found: google.test(code) }).toEqual({ file: rel(file), found: false });
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the agy argument denylist still guards both ways in: the direct child and the host launch", () => {
    const code = codeOf(DRIVER);
    const refusal = functionSource(code, "internalFlagRefusal");
    expect(refusal).toMatch(/AGY_INTERNAL_FLAGS\.some/);
    // spawnAntigravityViaAcp refuses before a child exists; spawnAntigravityOnHost refuses before a host does.
    expect(code.match(/internalFlagRefusal\(/g)!.length).toBeGreaterThanOrEqual(3);
    const onHost = code.slice(code.indexOf("export async function spawnAntigravityOnHost"));
    expect(onHost.indexOf("internalFlagRefusal(")).toBeGreaterThan(-1);
    expect(onHost.indexOf("internalFlagRefusal(")).toBeLessThan(onHost.indexOf("createAcpHostTransport("));
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the host is told to hide the key: the launch carries the key values in acp.redact", () => {
    const code = codeOf(DRIVER);
    const onHost = code.slice(code.indexOf("export async function spawnAntigravityOnHost"), code.indexOf("export interface AntigravityReattach"));
    expect(onHost).toMatch(/redact:\s*\[\.\.\.antigravityRedactStrings\(opts\.env\)/);
    // and the frozen options (stored in the host's state file) are built from fields that cannot hold it
    const frozen = functionSource(code, "freezeAntigravityDriver");
    expect(frozen).not.toMatch(/\benv\b|KEY|token/i);
  });
});
