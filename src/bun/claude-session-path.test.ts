// POSIX-only test suite (temp files and macOS paths).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect } from "bun:test";
import { homedir, tmpdir } from "node:os";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import path from "node:path";
import { claudeProjectDirName, encodeProjectPath, __forgetClaudeCwdsForTest, jsonlPathFor, rememberClaudeCwd } from "./claude-session-path.ts";

test.skipIf(AGETOR_WINDOWS_SKIP)("jsonlPathFor with home=null falls back to the system homedir", () => {
  const prev = process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  try {
    const p = jsonlPathFor("/a/b", "session-uuid", null);
    expect(p.startsWith(homedir())).toBe(true);
    expect(p).toBe(`${homedir()}/.claude/projects/${encodeProjectPath("/a/b")}/session-uuid.jsonl`);
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prev;
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("jsonlPathFor with home=null honors CLAUDE_CONFIG_DIR", () => {
  const prev = process.env.CLAUDE_CONFIG_DIR;
  const dir = mkdtempSync(path.join(tmpdir(), "claude-config-"));
  process.env.CLAUDE_CONFIG_DIR = dir;
  try {
    const p = jsonlPathFor("/a/b", "session-uuid", null);
    expect(p).toBe(`${dir}/projects/${encodeProjectPath("/a/b")}/session-uuid.jsonl`);
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prev;
  }
});


test.skipIf(AGETOR_WINDOWS_SKIP)("jsonlPathFor honors a per-harness CLAUDE_CONFIG_DIR override", () => {
  // claude treats CLAUDE_CONFIG_DIR as the `.claude/` equivalent, so the
  // override path itself is the root — no `.claude/` segment in between.
  const p = jsonlPathFor("/a/b", "session-uuid", "/tmp/alt-home");
  expect(p).toBe(`/tmp/alt-home/projects/${encodeProjectPath("/a/b")}/session-uuid.jsonl`);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("encodeProjectPath turns every slash and dot into a dash", () => {
  expect(encodeProjectPath("/Users/foo/bar")).toBe("-Users-foo-bar");
  expect(encodeProjectPath("/")).toBe("-");
  expect(encodeProjectPath("/a/b/c/d")).toBe("-a-b-c-d");
  // Dot segments (e.g. `.agetor`) collapse to double-dash where they meet
  // a separator — matches claude code's own directory naming under
  // ~/.claude/projects/. Without this, JSONL discovery looks at the wrong dir.
  expect(encodeProjectPath("/Users/foo/.agetor/worktrees/bar"))
    .toBe("-Users-foo--agetor-worktrees-bar");
  expect(encodeProjectPath("/x/y.z/q")).toBe("-x-y-z-q");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("encodeProjectPath also replaces underscores and other non-alphanumerics", () => {
  // Claude Code names the dir with every non-alphanumeric char turned into `-`;
  // keeping `_` made JSONL discovery time out for repos like `my_repo`.
  expect(encodeProjectPath("/Users/foo/git/my_repo"))
    .toBe("-Users-foo-git-my-repo");
  expect(encodeProjectPath("/Users/foo/my repo")).toBe("-Users-foo-my-repo");
});


test.skipIf(AGETOR_WINDOWS_SKIP)("a workdir that is a symlink uses the project folder of the path it resolves to, as Claude does", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "claude-link-"));
  __forgetClaudeCwdsForTest();
  try {
    const real = path.join(root, "real-repo");
    const link = path.join(root, "link-repo");
    mkdirSync(real);
    symlinkSync(real, link);
    const resolved = realpathSync.native(real);
    const configDir = path.join(root, "cfg");
    // Before anything resolved it the name is a pure string derivation: no filesystem access in the core.
    expect(claudeProjectDirName(link)).toBe(encodeProjectPath(link));
    expect(await rememberClaudeCwd(link)).toBe(resolved);
    expect(claudeProjectDirName(link)).toBe(encodeProjectPath(resolved));
    expect(claudeProjectDirName(link)).not.toBe(encodeProjectPath(link));
    expect(jsonlPathFor(link, "sid", configDir)).toBe(path.join(configDir, "projects", encodeProjectPath(resolved), "sid.jsonl"));
  } finally {
    __forgetClaudeCwdsForTest();
    rmSync(root, { recursive: true, force: true });
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a path that cannot be resolved keeps its own name when remembered", async () => {
  __forgetClaudeCwdsForTest();
  expect(await rememberClaudeCwd("/no/such/agetor-dir-xyz")).toBe("/no/such/agetor-dir-xyz");
  expect(claudeProjectDirName("/no/such/agetor-dir-xyz")).toBe(encodeProjectPath("/no/such/agetor-dir-xyz"));
  __forgetClaudeCwdsForTest();
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a workdir that cannot be resolved keeps the name of the path as given", () => {
  expect(claudeProjectDirName("/no/such/agetor-dir-xyz")).toBe(encodeProjectPath("/no/such/agetor-dir-xyz"));
});
