/**
 * `checkPermissionRule` says what Claude says. The table pins each answer, and Claude's own comes from the installed SDK's
 * `resolveSettings`, which reads a settings file the way `claude` does and starts no `claude`: an SDK that changes the rule
 * fails here. This file is in `host/` because only there may the Agent SDK be loaded.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { RuleBehavior } from "../../shared/claude-ext.ts";
import { checkPermissionRule, derivePermissionEntry, isValidPermissionEntry, type ApprovalRememberScope } from "../../shared/claude-permissions.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";

const ROOT = mkdtempSync(path.join(tmpdir(), "crule-"));
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");
afterAll(() => {
  restoreEnv();
  rmTestRoot(ROOT, path.join(ROOT, "data"));
});

const BEHAVIORS: readonly RuleBehavior[] = ["allow", "deny", "ask"];
let folders = 0;

/** The rules of `rules` that Claude keeps. Each call has its own folder: the SDK remembers a file it has read. */
async function keptByClaude(rules: readonly string[], behavior: RuleBehavior): Promise<Set<string>> {
  const { resolveSettings } = await import("@anthropic-ai/claude-agent-sdk");
  const cwd = path.join(ROOT, `p${(folders += 1)}`);
  mkdirSync(path.join(cwd, ".claude"), { recursive: true });
  // A rule every version takes: an answer without it is no answer about the others.
  writeFileSync(path.join(cwd, ".claude", "settings.json"), JSON.stringify({ permissions: { [behavior]: ["Bash(control *)", ...rules] } }));
  const { sources } = await resolveSettings({ cwd, settingSources: ["project"] });
  const kept = new Set(sources.find((s) => s.source === "project")?.settings.permissions?.[behavior] ?? []);
  expect(kept.has("Bash(control *)")).toBe(true);
  return kept;
}

/** Taken in all three lists. */
const TAKEN = [
  "Bash", "Bash(*)", "Bash(git status)", "Bash(git *)", "Bash(npm run build:*)", "Bash(a:* b)", "Bash( )",
  'Bash(node -e "f()")', "Bash(echo $((1+1)))", "Bash(foo (bar))", "Bash(a))", "Bash(cat <<'EOF'\nhi\nEOF)", "Bash(echo \\(a\\))", "Bash(echo \\()",
  "Bash(C:\\tools\\\\(x86)\\run.exe *)", " Bash(rm *)", "Bash (rm *)", "Bash ",
  "Edit(app/(auth)/**)", "Edit(docs/**)", "Edit(C:\\Projects\\[(]drafts)\\**)", "Read(src)", "Read(*)", "Write(src/**)", "Grep(a:*)", "MultiEdit(a:*)",
  "WebFetch", "WebFetch(*)", "WebFetch(domain:x)", "WebFetch(domain:*.example.com)", "WebFetch(domain:)", "WebSearch", "WebSearch(*)", "WebSearch(a b)",
  "Task", "Task(x)", "Agent(Explore)", "Skill(a:b)", "my_tool", "my_tool(x)", "my-server__get", "Élan", "1x", "(a)", "Bash_x(x)",
  "mcp__github", "mcp__github__*", "mcp__github__get_*", "mcp__my-server__get", "mcp__docs.example.com__search", "mcp__my server", "mcp__a-\u202eb", "mcp__", "mcp____a", "mcp____a(b)",
];
/** Taken to deny and to ask, not to allow: a `*` that widens more than one server's tools. */
const NOT_TO_ALLOW = ["*", "Bash*", "Bash*(x)", "mcp__*", "mcp__*__get", "mcp__a*__get", "mcp____*", "*_x"];
const REFUSED = [
  "", " ", "bash", "bash(rm *)", "bash(*)", "éBash", "my-tool", "npm test",
  "Bash()", "()", "Bash(a", "Bash)", "Bash)a(", "Bash(a)b", "Bash(rm *) ", "Bash(a\\)", "Bash(a) (b", "Bash(echo \\(a))", "Bash(C:\\tools\\(x86)\\run.exe *)", "Edit(C:\\Projects\\(drafts)\\**)",
  "Bash(:*)", "Read(src:*)", "Edit(a:*)", "Glob(a:*)", "Cd(a:*)",
  "WebFetch(https://evil.example/*)", "WebFetch(http)", "WebFetch(evil.example)", "WebFetch(domain:https://x)", "WebFetch( domain:x)", "WebSearch(a*)", "WebSearch(a?)",
  "mcp__github(delete_*)", "mcp__github()", "mcp__github(*)", "mcp__github__get(x)",
];

describe("a rule is taken exactly when Claude takes it", () => {
  for (const behavior of BEHAVIORS) {
    const rows: [string, boolean][] = [
      ...TAKEN.map((r): [string, boolean] => [r, true]),
      ...NOT_TO_ALLOW.map((r): [string, boolean] => [r, behavior !== "allow"]),
      ...REFUSED.map((r): [string, boolean] => [r, false]),
    ];
    test(`${behavior}: the installed SDK, and this check, answer the table`, async () => {
      const kept = await keptByClaude(rows.map(([r]) => r), behavior);
      expect(rows.map(([r]) => [r, kept.has(r)])).toEqual(rows);
      expect(rows.map(([r]) => [r, checkPermissionRule(r, behavior).ok])).toEqual(rows);
    });
  }

  test("and every rule put together from the parts that matter", async () => {
    const names = ["", "Bash", "bash", "Read", "MultiEdit", "WebFetch", "WebSearch", "x_y", "Task", "mcp__a", "mcp__a__b*", "mcp__*", "mcp____b", "Bash*", "a\\", " "];
    const bits = ["", "*", ":*", "a:*", "a", "(", ")", "(a)", "\\(", "\\)", "\\\\(", "\\(a\\)", "\\\\", "domain:x", "domain:*", "://", "?", "\n", " "];
    const rules = new Set<string>(names);
    for (const n of names) for (const a of bits) for (const b of bits) for (const end of [")", "", ") "]) rules.add(`${n}(${a}${b}${end}`);
    expect(rules.size).toBeGreaterThan(5000);
    for (const behavior of BEHAVIORS) {
      const kept = await keptByClaude([...rules], behavior);
      expect([...rules].filter((r) => kept.has(r) !== checkPermissionRule(r, behavior).ok)).toEqual([]);
      expect(kept.size).toBeGreaterThan(500);
    }
  });

  test("with no behavior named, a rule must pass as an allow rule", () => {
    for (const r of NOT_TO_ALLOW) expect([r, isValidPermissionEntry(r), isValidPermissionEntry(r, "deny")]).toEqual([r, false, true]);
  });
});

test("what Agetor writes from a tool call is always taken by Claude", async () => {
  const texts = ["git status", "a:*", ":*", "echo $((1+1))", "a \\(", "a\\", "C:\\x\\", "/a b/(c)/d.ts", "/a:*/b.ts", "/a/b:*", "\\(a) b", "*", "", "/x\\", "https://h.example/a", "https://[::1]/"];
  const tools = ["Bash", "Edit", "MultiEdit", "NotebookEdit", "Read", "WebFetch", "bash", "mcp__a__b", "mcp__a b", "odd tool", "*"];
  const scopes: ApprovalRememberScope[] = ["tool", "bash_exact", "bash_prefix", "path_exact", "path_prefix", "host_exact"];
  const written = new Set<string>();
  for (const tool of tools) for (const t of texts) for (const scope of scopes) {
    const entry = derivePermissionEntry(tool, { command: t, file_path: t, url: t }, scope);
    if (entry !== null) written.add(entry);
  }
  expect(written.size).toBeGreaterThan(30);
  const kept = await keptByClaude([...written], "allow");
  expect([...written].filter((r) => !kept.has(r))).toEqual([]);
});
