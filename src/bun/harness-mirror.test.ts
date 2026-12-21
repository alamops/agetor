// POSIX-only test suite (shell/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

// Safe transfer engine + mirror (T04/TT4).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { rmTestRoot, snapshotTestEnv } from "./test-data-dir.ts";

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR"]);
/** Every folder this file makes is in here, and goes with it. */
const ROOT = mkdtempSync(path.join(tmpdir(), "agetor-mirror-"));
const DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_DATA_DIR = DATA_DIR;

type Db = typeof import("./db.ts");
let dbm: Db;
let mirror: typeof import("./harness-mirror.ts");
let transfer: typeof import("./harness-file-transfer.ts");
let stacks: typeof import("./harness-stacks.ts");
let restore: (() => void) | undefined;

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  dbm = await import("./db.ts");
  mirror = await import("./harness-mirror.ts");
  transfer = await import("./harness-file-transfer.ts");
  stacks = await import("./harness-stacks.ts");
  const { snapshotHarnessState } = await import("./test-harness-state.ts");
  restore = snapshotHarnessState();
});

afterAll(() => {
  restore?.();
  restoreEnv();
  rmTestRoot(ROOT, DATA_DIR);
});

let seq = 0;
function unique(slug: string): string {
  seq++;
  return `${slug}-${seq}`;
}

function alias(id: string, home: string): string {
  if (!dbm.harnesses.get(id)) {
    dbm.harnesses.insert({ id, kind: "claude-code", label: id, home, env: {} } as never);
  }
  return id;
}

function write(p: string, text: string): void {
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, text);
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("atomic transfer primitives", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("atomicWriteFile creates a 0600 file and replaces a symlink", async () => {
    const dir = mkdtempSync(path.join(ROOT, "agetor-atomic-"));
    const target = path.join(dir, "a.json");
    writeFileSync(target, "old");
    chmodSync(target, 0o644);
    await transfer.atomicWriteFile(target, "new");
    expect(readFileSync(target, "utf8")).toBe("new");
    expect(statSync(target).mode & 0o777).toBe(0o600);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("copyRegularFile refuses a symlink and a FIFO-like special file", async () => {
    const dir = mkdtempSync(path.join(ROOT, "agetor-copy-"));
    const real = path.join(dir, "real");
    writeFileSync(real, "x");
    const link = path.join(dir, "link");
    symlinkSync(real, link);
    await expect(transfer.copyRegularFile(link, path.join(dir, "out"))).rejects.toThrow(/symlink/);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("assertNotCredentialPath refuses a never path", () => {
    expect(() => transfer.assertNotCredentialPath("auth.json", "codex")).toThrow();
    expect(() => transfer.assertNotCredentialPath("settings.json", "claude-code")).not.toThrow();
    expect(() => transfer.assertNotCredentialPath("../x", "claude-code")).toThrow();
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("mirrorStack", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("merges config, copies the allowlist and never copies credentials", async () => {
    const primary = mkdtempSync(path.join(ROOT, "agetor-primary-"));
    const backup = mkdtempSync(path.join(ROOT, "agetor-backup-"));
    const a = alias(unique("mirror-a"), primary);
    const b = alias(unique("mirror-b"), backup);
    const stack = await stacks.harnessStacks.create({ label: "mirror", kind: "claude-code", members: [a, b], mirrorMode: "full" });

    write(path.join(primary, "settings.json"), JSON.stringify({
      model: "opus",
      env: {
        ANTHROPIC_API_KEY: "primary-secret",
        AWS_SECRET_ACCESS_KEY: "primary-aws-secret",
        AWS_BEARER_TOKEN_BEDROCK: "primary-bedrock-token",
        AZURE_OPENAI_API_KEY: "primary-azure-key",
        GOOGLE_APPLICATION_CREDENTIALS: "/primary/gcp.json",
        ANTHROPIC_CUSTOM_HEADERS: "Authorization: Bearer primary-header-secret",
        ANTHROPIC_BASE_URL: "https://example.invalid",
        SHARED: "primary",
      },
      hooks: { PostToolUse: [{ command: "primary-hook" }] },
      permissions: { allow: ["Bash"] },
    }));
    write(path.join(backup, "settings.json"), JSON.stringify({
      model: "sonnet",
      env: { ANTHROPIC_API_KEY: "backup-own-key" },
      hooks: { PostToolUse: [{ command: "backup-hook" }] },
    }));
    write(path.join(primary, ".credentials.json"), "SECRET");
    write(path.join(primary, "skills", "one", "SKILL.md"), "# one");
    write(path.join(primary, "projects", "p", "s.jsonl"), "transcript");
    write(path.join(backup, ".credentials.json"), "SECRET2");

    const result = await mirror.mirrorStack(stack, {});
    expect(result.warnings.some((w) => w.includes("stripped"))).toBe(true);

    const merged = JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"));
    expect(merged.model).toBe("opus");
    expect(merged.env.SHARED).toBe("primary");
    // The primary's provider login key is stripped; the backup's own survives.
    expect(merged.env.ANTHROPIC_API_KEY).toBe("backup-own-key");
    expect(readFileSync(path.join(backup, "settings.json"), "utf8")).not.toContain("primary-secret");
    // Cloud/vendor credentials are stripped by the same control (review S1):
    // inheriting any of them would run the backup as the primary.
    const mergedText = readFileSync(path.join(backup, "settings.json"), "utf8");
    for (const secret of [
      "primary-aws-secret",
      "primary-bedrock-token",
      "primary-azure-key",
      "/primary/gcp.json",
      "primary-header-secret",
    ]) {
      expect(mergedText).not.toContain(secret);
    }
    expect(merged.env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(merged.env.AWS_BEARER_TOKEN_BEDROCK).toBeUndefined();
    expect(merged.env.AZURE_OPENAI_API_KEY).toBeUndefined();
    expect(merged.env.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
    expect(merged.env.ANTHROPIC_CUSTOM_HEADERS).toBeUndefined();
    // A provider selector is a login choice, not configuration: the primary's
    // endpoint never becomes the backup's (review S3).
    expect(merged.env.ANTHROPIC_BASE_URL).toBeUndefined();
    // Full mode: the primary's hooks object replaces the backup's outright
    // (review S14) — the backup's hook does not survive as a second entry.
    expect(merged.hooks.PostToolUse).toEqual([{ command: "primary-hook" }]);

    expect(readFileSync(path.join(backup, "skills", "one", "SKILL.md"), "utf8")).toBe("# one");
    expect(existsSync(path.join(backup, "projects"))).toBe(false);
    // Never copied: the backup's own credentials file stays byte-identical.
    expect(readFileSync(path.join(backup, ".credentials.json"), "utf8")).toBe("SECRET2");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("skipped mirror entries are warnings, not silent", async () => {
    const primary = mkdtempSync(path.join(ROOT, "agetor-primary-skip-"));
    const backup = mkdtempSync(path.join(ROOT, "agetor-backup-skip-"));
    const a = alias(unique("skip-a"), primary);
    const b = alias(unique("skip-b"), backup);
    const stack = await stacks.harnessStacks.create({ label: "skip", kind: "claude-code", members: [a, b], mirrorMode: "full" });
    write(path.join(primary, "skills", "real", "SKILL.md"), "# real");
    const target = mkdtempSync(path.join(ROOT, "agetor-skip-target-"));
    write(path.join(target, "outside.md"), "outside");
    // A NESTED symlink is still skipped (only top-level entries are linked).
    symlinkSync(target, path.join(primary, "skills", "real", "linked"));
    const result = await mirror.mirrorStack(stack, {});
    expect(result.warnings.some((w) => w.includes("skills: skipped 1 entry"))).toBe(true);
    expect(existsSync(path.join(backup, "skills", "real", "SKILL.md"))).toBe(true);
    expect(existsSync(path.join(backup, "skills", "real", "linked"))).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("safe mode skips hooks, permissions, status line and helper commands and keeps the backup's own (review S6)", async () => {
    const primary = mkdtempSync(path.join(ROOT, "agetor-primary-safe-"));
    const backup = mkdtempSync(path.join(ROOT, "agetor-backup-safe-"));
    const a = alias(unique("safe-a"), primary);
    const b = alias(unique("safe-b"), backup);
    const stack = await stacks.harnessStacks.create({ label: "safe", kind: "claude-code", members: [a, b], mirrorMode: "safe" });
    write(path.join(primary, "settings.json"), JSON.stringify({
      hooks: { A: 1 },
      permissions: { allow: ["x"] },
      statusLine: { type: "command", command: "/primary/status.sh" },
      otelHeadersHelper: "/primary/otel-headers.sh",
      enabledPlugins: { "p@m": true },
      model: "opus",
    }));
    write(path.join(backup, "settings.json"), JSON.stringify({
      hooks: { B: 2 },
      statusLine: { type: "command", command: "/backup/status.sh" },
      model: "haiku",
    }));
    write(path.join(primary, ".claude.json"), JSON.stringify({ mcpServers: { alpha: { command: "alpha" } } }));
    write(path.join(primary, "plugins", "cache", "m", "p", "1", "SKILL.md"), "# plugin");
    await mirror.mirrorStack(stack, {});
    const merged = JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"));
    expect(merged.model).toBe("opus");
    expect(merged.hooks).toEqual({ B: 2 });
    expect(merged.permissions).toBeUndefined();
    expect(merged.statusLine).toEqual({ type: "command", command: "/backup/status.sh" });
    expect(merged.otelHeadersHelper).toBeUndefined();
    // Plugins and MCP servers are still mirrored in safe mode.
    expect(merged.enabledPlugins).toEqual({ "p@m": true });
    expect(JSON.parse(readFileSync(path.join(backup, ".claude.json"), "utf8")).mcpServers.alpha).toEqual({ command: "alpha" });
    expect(readFileSync(path.join(backup, "plugins", "cache", "m", "p", "1", "SKILL.md"), "utf8")).toBe("# plugin");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Codex config.toml merge keeps backup-only tables and never inherits projects", async () => {
    const primary = mkdtempSync(path.join(ROOT, "agetor-codex-p-"));
    const backup = mkdtempSync(path.join(ROOT, "agetor-codex-b-"));
    const a = unique("cx-a");
    const b = unique("cx-b");
    if (!dbm.harnesses.get(a)) dbm.harnesses.insert({ id: a, kind: "codex", label: a, home: primary, env: {} } as never);
    if (!dbm.harnesses.get(b)) dbm.harnesses.insert({ id: b, kind: "codex", label: b, home: backup, env: {} } as never);
    const stack = await stacks.harnessStacks.create({ label: "codex", kind: "codex", members: [a, b], mirrorMode: "full" });
    const pRoot = path.join(primary, ".codex");
    const bRoot = path.join(backup, ".codex");
    write(path.join(pRoot, "config.toml"), [
      'model = "gpt-5"',
      "[mcp_servers.alpha]",
      'command = "alpha"',
      '[projects."/primary/secret"]',
      'trust_level = "trusted"',
    ].join("\n"));
    write(path.join(bRoot, "config.toml"), [
      'model = "gpt-4"',
      "[mcp_servers.beta]",
      'command = "beta"',
      '[projects."/backup/mine"]',
      'trust_level = "trusted"',
    ].join("\n"));
    await mirror.mirrorStack(stack, {});
    const merged = readFileSync(path.join(bRoot, "config.toml"), "utf8");
    const parsed = Bun.TOML.parse(merged) as Record<string, unknown>;
    expect((parsed.mcp_servers as Record<string, unknown>).alpha).toBeTruthy();
    expect((parsed.mcp_servers as Record<string, unknown>).beta).toBeTruthy();
    expect((parsed.projects as Record<string, unknown>)["/backup/mine"]).toBeTruthy();
    expect((parsed.projects as Record<string, unknown>)["/primary/secret"]).toBeUndefined();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Codex top-level scalars: primary wins, backup-only keys survive", async () => {
    const primary = mkdtempSync(path.join(ROOT, "agetor-codex-top-p-"));
    const backup = mkdtempSync(path.join(ROOT, "agetor-codex-top-b-"));
    const a = unique("cxt-a");
    const b = unique("cxt-b");
    if (!dbm.harnesses.get(a)) dbm.harnesses.insert({ id: a, kind: "codex", label: a, home: primary, env: {} } as never);
    if (!dbm.harnesses.get(b)) dbm.harnesses.insert({ id: b, kind: "codex", label: b, home: backup, env: {} } as never);
    const stack = await stacks.harnessStacks.create({ label: "codex-top", kind: "codex", members: [a, b], mirrorMode: "full" });
    const pRoot = path.join(primary, ".codex");
    const bRoot = path.join(backup, ".codex");
    write(path.join(pRoot, "config.toml"), [
      'model = "gpt-5"',
      "notify = [",
      '  "primary-hook",',
      "]",
      "[mcp_servers.alpha]",
      'command = "alpha"',
    ].join("\n"));
    write(path.join(bRoot, "config.toml"), [
      'model = "gpt-4"',
      'model_reasoning_effort = "low"',
      'backup_only = "keep-me"',
      "[mcp_servers.beta]",
      'command = "beta"',
    ].join("\n"));
    await mirror.mirrorStack(stack, {});
    const merged = readFileSync(path.join(bRoot, "config.toml"), "utf8");
    const parsed = Bun.TOML.parse(merged) as Record<string, unknown>;
    // Primary scalar replaces the backup's; the backup-only keys survive.
    expect(parsed.model).toBe("gpt-5");
    expect(parsed.model_reasoning_effort).toBe("low");
    expect(parsed.backup_only).toBe("keep-me");
    expect(parsed.notify).toEqual(["primary-hook"]);
    expect((parsed.mcp_servers as Record<string, unknown>).beta).toBeTruthy();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("safe mode keeps the backup's own section when the primary section is excluded", async () => {
    const primary = mkdtempSync(path.join(ROOT, "agetor-codex-safe-p-"));
    const backup = mkdtempSync(path.join(ROOT, "agetor-codex-safe-b-"));
    const a = unique("cxs-a");
    const b = unique("cxs-b");
    if (!dbm.harnesses.get(a)) dbm.harnesses.insert({ id: a, kind: "codex", label: a, home: primary, env: {} } as never);
    if (!dbm.harnesses.get(b)) dbm.harnesses.insert({ id: b, kind: "codex", label: b, home: backup, env: {} } as never);
    const stack = await stacks.harnessStacks.create({ label: "codex-safe", kind: "codex", members: [a, b], mirrorMode: "safe" });
    write(path.join(primary, ".codex", "config.toml"), "[hooks]\nprimary_hook = true\n");
    write(path.join(backup, ".codex", "config.toml"), "[hooks]\nbackup_hook = true\n");
    await mirror.mirrorStack(stack, {});
    const parsed = Bun.TOML.parse(readFileSync(path.join(backup, ".codex", "config.toml"), "utf8")) as Record<string, unknown>;
    expect(parsed.hooks).toEqual({ backup_hook: true });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the copy is additive: backup-only files and directories survive", async () => {
    const primary = mkdtempSync(path.join(ROOT, "agetor-add-p-"));
    const backup = mkdtempSync(path.join(ROOT, "agetor-add-b-"));
    const a = alias(unique("add-a"), primary);
    const b = alias(unique("add-b"), backup);
    const stack = await stacks.harnessStacks.create({ label: "additive", kind: "claude-code", members: [a, b], mirrorMode: "full" });
    write(path.join(primary, "skills", "shared", "SKILL.md"), "# shared");
    write(path.join(primary, "plugins", "data", "from-primary.json"), "{}");
    write(path.join(backup, "skills", "backup-only", "SKILL.md"), "# mine");
    write(path.join(backup, "skills", "shared", "LOCAL.md"), "# local note");

    await mirror.mirrorStack(stack, {});

    expect(readFileSync(path.join(backup, "skills", "shared", "SKILL.md"), "utf8")).toBe("# shared");
    // Destination-only sibling and file are not deleted by the mirror.
    expect(readFileSync(path.join(backup, "skills", "backup-only", "SKILL.md"), "utf8")).toBe("# mine");
    expect(readFileSync(path.join(backup, "skills", "shared", "LOCAL.md"), "utf8")).toBe("# local note");
    expect(readFileSync(path.join(backup, "plugins", "data", "from-primary.json"), "utf8")).toBe("{}");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a marketplace's .git (and any token in it) never reaches the backup", async () => {
    const primary = mkdtempSync(path.join(ROOT, "agetor-git-p-"));
    const backup = mkdtempSync(path.join(ROOT, "agetor-git-b-"));
    const a = alias(unique("git-a"), primary);
    const b = alias(unique("git-b"), backup);
    const stack = await stacks.harnessStacks.create({ label: "git", kind: "claude-code", members: [a, b], mirrorMode: "full" });
    write(path.join(primary, "plugins", "marketplaces", "m", "marketplace.json"), "{}");
    write(
      path.join(primary, "plugins", "marketplaces", "m", ".git", "config"),
      '[remote "origin"]\n  url = https://x-access-token:PLANTED-TOKEN@github.com/acme/private.git\n',
    );
    write(path.join(primary, "plugins", "cache", "m", "p", "1", "SKILL.md"), "# plugin");

    const result = await mirror.mirrorStack(stack, {});

    expect(readFileSync(path.join(backup, "plugins", "marketplaces", "m", "marketplace.json"), "utf8")).toBe("{}");
    expect(existsSync(path.join(backup, "plugins", "marketplaces", "m", ".git"))).toBe(false);
    // The payload is copied so the backup can load the plugin itself.
    expect(readFileSync(path.join(backup, "plugins", "cache", "m", "p", "1", "SKILL.md"), "utf8")).toBe("# plugin");
    // No file under the backup home may carry the planted token.
    expect(JSON.stringify(result.warnings)).not.toContain("PLANTED-TOKEN");
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const abs = path.join(dir, name);
        const st = lstatSync(abs);
        if (st.isDirectory()) walk(abs);
        else if (st.isFile() && readFileSync(abs, "utf8").includes("PLANTED-TOKEN")) hits.push(abs);
      }
    };
    walk(backup);
    expect(hits).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)(".claude.json merges mcpServers and enabledPlugins without copying the primary's account/session blob", async () => {
    const primary = mkdtempSync(path.join(ROOT, "agetor-cj-p-"));
    const backup = mkdtempSync(path.join(ROOT, "agetor-cj-b-"));
    const a = alias(unique("cj-a"), primary);
    const b = alias(unique("cj-b"), backup);
    const stack = await stacks.harnessStacks.create({ label: "claude-json", kind: "claude-code", members: [a, b], mirrorMode: "full" });

    write(path.join(primary, ".claude.json"), JSON.stringify({
      mcpServers: {
        alpha: { command: "alpha-server" },
        shared: { command: "primary-shared" },
      },
      enabledPlugins: { "p@m": true },
      // Account/session state in the same blob must never cross accounts.
      oauthAccount: { emailAddress: "primary@example.invalid", accountUuid: "uuid-primary" },
      projects: { "/primary/project": { allowedTools: ["Bash"] } },
      numStartups: 42,
    }));
    write(path.join(backup, ".claude.json"), JSON.stringify({
      mcpServers: {
        beta: { command: "beta-server" },
        shared: { command: "backup-shared" },
      },
      enabledPlugins: { "own@m": true },
      hooks: { Stop: [{ command: "backup-hook" }] },
      projects: { "/backup/project": { hasTrustDialogAccepted: true } },
    }));

    const result = await mirror.mirrorStack(stack, {});

    expect(result.warnings).toEqual([]);
    const dest = path.join(backup, ".claude.json");
    const merged = JSON.parse(readFileSync(dest, "utf8"));
    // MCP servers are the feature's promise: the primary's servers arrive, a
    // backup-only server survives, and the primary wins a shared name.
    expect(merged.mcpServers.alpha).toEqual({ command: "alpha-server" });
    expect(merged.mcpServers.beta).toEqual({ command: "beta-server" });
    expect(merged.mcpServers.shared.command).toBe("primary-shared");
    expect(merged.enabledPlugins).toEqual({ "own@m": true, "p@m": true });
    // Additive: the backup's own blob keys survive, the primary's account and
    // project state do not leak in (only the two allowlisted keys are copied).
    expect(merged.hooks).toEqual({ Stop: [{ command: "backup-hook" }] });
    expect(merged.projects).toEqual({ "/backup/project": { hasTrustDialogAccepted: true } });
    expect(merged.oauthAccount).toBeUndefined();
    expect(merged.numStartups).toBeUndefined();
    // The merged blob is written user-only, like every other mirror write.
    expect(statSync(dest).mode & 0o777).toBe(0o600);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a malformed primary .claude.json is left alone with a warning", async () => {
    const primary = mkdtempSync(path.join(ROOT, "agetor-cj-bad-p-"));
    const backup = mkdtempSync(path.join(ROOT, "agetor-cj-bad-b-"));
    const a = alias(unique("cj-bad-a"), primary);
    const b = alias(unique("cj-bad-b"), backup);
    const stack = await stacks.harnessStacks.create({ label: "claude-json-bad", kind: "claude-code", members: [a, b], mirrorMode: "safe" });
    write(path.join(primary, ".claude.json"), "{not json");

    const result = await mirror.mirrorStack(stack, {});

    expect(result.warnings.some((w) => w.includes(".claude.json: primary file is not a JSON object"))).toBe(true);
    // No half-written blob on the account: an unmergeable source must not
    // replace the backup's real config.
    expect(existsSync(path.join(backup, ".claude.json"))).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an unreadable backup .claude.json (symlink) is left untouched", async () => {
    const primary = mkdtempSync(path.join(ROOT, "agetor-cj-link-p-"));
    const backup = mkdtempSync(path.join(ROOT, "agetor-cj-link-b-"));
    const outside = mkdtempSync(path.join(ROOT, "agetor-cj-link-outside-"));
    const a = alias(unique("cj-link-a"), primary);
    const b = alias(unique("cj-link-b"), backup);
    const stack = await stacks.harnessStacks.create({ label: "claude-json-link", kind: "claude-code", members: [a, b], mirrorMode: "full" });
    write(path.join(primary, ".claude.json"), JSON.stringify({ mcpServers: { alpha: { command: "a" } } }));
    const real = path.join(outside, "backup-claude.json");
    write(real, JSON.stringify({ mcpServers: { beta: { command: "b" } }, keep_me: true }));
    symlinkSync(real, path.join(backup, ".claude.json"));

    const result = await mirror.mirrorStack(stack, {});

    expect(result.warnings.some((w) => w.includes(".claude.json: backup file is a symlink"))).toBe(true);
    // The link target is never replaced or followed.
    expect(JSON.parse(readFileSync(real, "utf8"))).toEqual({ mcpServers: { beta: { command: "b" } }, keep_me: true });
    expect(lstatSync(path.join(backup, ".claude.json")).isSymbolicLink()).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a malformed primary plugin registry leaves the backup's registry untouched", async () => {
    const primary = mkdtempSync(path.join(ROOT, "agetor-reg-bad-p-"));
    const backup = mkdtempSync(path.join(ROOT, "agetor-reg-bad-b-"));
    const a = alias(unique("reg-bad-a"), primary);
    const b = alias(unique("reg-bad-b"), backup);
    const stack = await stacks.harnessStacks.create({ label: "registry-bad", kind: "claude-code", members: [a, b], mirrorMode: "full" });
    write(path.join(primary, "plugins", "installed_plugins.json"), "{broken");
    const own = JSON.stringify({ version: 2, plugins: { "own@m": [{ scope: "user" }] } });
    write(path.join(backup, "plugins", "installed_plugins.json"), own);

    const result = await mirror.mirrorStack(stack, {});

    expect(
      result.warnings.some((w) => w.includes("installed_plugins.json: primary file is not a JSON object")),
    ).toBe(true);
    expect(readFileSync(path.join(backup, "plugins", "installed_plugins.json"), "utf8")).toBe(own);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("plugin registries are merged with paths rewritten to the backup, keeping backup-only entries", async () => {
    const primary = mkdtempSync(path.join(ROOT, "agetor-reg-p-"));
    const backup = mkdtempSync(path.join(ROOT, "agetor-reg-b-"));
    const a = alias(unique("reg-a"), primary);
    const b = alias(unique("reg-b"), backup);
    const stack = await stacks.harnessStacks.create({ label: "registry", kind: "claude-code", members: [a, b], mirrorMode: "full" });
    write(path.join(primary, "plugins", "cache", "m", "p", "1", "SKILL.md"), "# primary plugin");
    write(path.join(primary, "plugins", "installed_plugins.json"), JSON.stringify({
      version: 2,
      plugins: {
        "p@m": [{ scope: "user", installPath: path.join(primary, "plugins", "cache", "m", "p", "1"), version: "1" }],
      },
    }));
    write(path.join(primary, "plugins", "known_marketplaces.json"), JSON.stringify({
      m: { source: { source: "github", repo: "acme/m" }, installLocation: path.join(primary, "plugins", "marketplaces", "m") },
    }));
    write(path.join(backup, "plugins", "installed_plugins.json"), JSON.stringify({
      version: 2,
      plugins: {
        "own@m2": [{ scope: "user", installPath: path.join(backup, "plugins", "cache", "m2", "own", "1"), version: "1" }],
      },
    }));

    await mirror.mirrorStack(stack, {});

    const registry = JSON.parse(readFileSync(path.join(backup, "plugins", "installed_plugins.json"), "utf8"));
    const installPath = registry.plugins["p@m"][0].installPath as string;
    expect(installPath.startsWith(path.resolve(backup))).toBe(true);
    expect(installPath).not.toContain(path.resolve(primary));
    // The backup's own plugin entry survives the merge.
    expect(registry.plugins["own@m2"][0].installPath.startsWith(path.resolve(backup))).toBe(true);
    const marketplaces = JSON.parse(readFileSync(path.join(backup, "plugins", "known_marketplaces.json"), "utf8"));
    expect((marketplaces.m.installLocation as string).startsWith(path.resolve(backup))).toBe(true);
    expect(marketplaces.m.installLocation).not.toContain(path.resolve(primary));
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("user-level CLAUDE.md and output-styles are mirrored (review M2)", async () => {
    const primary = mkdtempSync(path.join(ROOT, "agetor-mem-p-"));
    const backup = mkdtempSync(path.join(ROOT, "agetor-mem-b-"));
    const a = alias(unique("mem-a"), primary);
    const b = alias(unique("mem-b"), backup);
    const stack = await stacks.harnessStacks.create({ label: "memory", kind: "claude-code", members: [a, b], mirrorMode: "full" });
    write(path.join(primary, "CLAUDE.md"), "# standing instructions");
    write(path.join(primary, "output-styles", "concise.md"), "be brief");

    const result = await mirror.mirrorStack(stack, {});

    expect(readFileSync(path.join(backup, "CLAUDE.md"), "utf8")).toBe("# standing instructions");
    expect(readFileSync(path.join(backup, "output-styles", "concise.md"), "utf8")).toBe("be brief");
    expect(result.warnings).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Codex AGENTS.md is mirrored (review M2)", async () => {
    const primary = mkdtempSync(path.join(ROOT, "agetor-agents-p-"));
    const backup = mkdtempSync(path.join(ROOT, "agetor-agents-b-"));
    const a = unique("agents-a");
    const b = unique("agents-b");
    if (!dbm.harnesses.get(a)) dbm.harnesses.insert({ id: a, kind: "codex", label: a, home: primary, env: {} } as never);
    if (!dbm.harnesses.get(b)) dbm.harnesses.insert({ id: b, kind: "codex", label: b, home: backup, env: {} } as never);
    const stack = await stacks.harnessStacks.create({ label: "agents", kind: "codex", members: [a, b], mirrorMode: "full" });
    write(path.join(primary, ".codex", "AGENTS.md"), "# codex instructions");

    await mirror.mirrorStack(stack, {});

    expect(readFileSync(path.join(backup, ".codex", "AGENTS.md"), "utf8")).toBe("# codex instructions");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("installed_plugins.json merges install records by scope, not as a plain union (review S1)", async () => {
    const primary = mkdtempSync(path.join(ROOT, "agetor-scope-p-"));
    const backup = mkdtempSync(path.join(ROOT, "agetor-scope-b-"));
    const a = alias(unique("scope-a"), primary);
    const b = alias(unique("scope-b"), backup);
    const stack = await stacks.harnessStacks.create({ label: "scope", kind: "claude-code", members: [a, b], mirrorMode: "full" });
    write(path.join(primary, "plugins", "cache", "m", "p", "1", "SKILL.md"), "# primary plugin");
    write(path.join(primary, "plugins", "installed_plugins.json"), JSON.stringify({
      version: 2,
      plugins: {
        "p@m": [
          { scope: "user", installPath: path.join(primary, "plugins", "cache", "m", "p", "1"), version: "1" },
        ],
      },
    }));
    write(path.join(backup, "plugins", "installed_plugins.json"), JSON.stringify({
      version: 2,
      plugins: {
        "p@m": [
          { scope: "user", installPath: path.join(backup, "plugins", "cache", "m", "p", "0"), version: "0" },
          { scope: "project", installPath: path.join(backup, "plugins", "cache", "m", "p", "local"), version: "0" },
        ],
      },
    }));

    await mirror.mirrorStack(stack, {});

    const records = JSON.parse(readFileSync(path.join(backup, "plugins", "installed_plugins.json"), "utf8"))
      .plugins["p@m"] as Array<{ scope: string; installPath: string }>;
    // One user-scope record (the primary's, rewritten), never two.
    expect(records.filter((r) => r.scope === "user")).toHaveLength(1);
    expect(records.find((r) => r.scope === "user")?.installPath.startsWith(path.resolve(backup))).toBe(true);
    // A backup-only scope survives the merge.
    expect(records.find((r) => r.scope === "project")?.installPath.startsWith(path.resolve(backup))).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("installed_plugins.json keeps every project record: keyed by scope + projectPath (R17-M1)", async () => {
    const primary = mkdtempSync(path.join(ROOT, "agetor-proj-p-"));
    const backup = mkdtempSync(path.join(ROOT, "agetor-proj-b-"));
    const a = alias(unique("proj-a"), primary);
    const b = alias(unique("proj-b"), backup);
    const stack = await stacks.harnessStacks.create({ label: "project-records", kind: "claude-code", members: [a, b], mirrorMode: "full" });
    write(path.join(primary, "plugins", "cache", "m", "p", "1", "SKILL.md"), "# primary plugin");
    const primaryOne = "/repos/one";
    const primaryTwo = "/repos/two";
    const backupOwn = "/repos/backup-own";
    write(path.join(primary, "plugins", "installed_plugins.json"), JSON.stringify({
      version: 2,
      plugins: {
        "p@m": [
          { scope: "user", installPath: path.join(primary, "plugins", "cache", "m", "p", "1"), version: "1" },
          { scope: "project", projectPath: primaryOne, installPath: path.join(primary, "plugins", "cache", "m", "p", "1"), version: "1" },
          { scope: "project", projectPath: primaryTwo, installPath: path.join(primary, "plugins", "cache", "m", "p", "1"), version: "1" },
        ],
      },
    }));
    write(path.join(backup, "plugins", "installed_plugins.json"), JSON.stringify({
      version: 2,
      plugins: {
        "p@m": [
          { scope: "user", installPath: path.join(backup, "plugins", "cache", "m", "p", "0"), version: "0" },
          { scope: "project", projectPath: backupOwn, installPath: path.join(backup, "plugins", "cache", "m", "p", "0"), version: "0" },
        ],
      },
    }));

    await mirror.mirrorStack(stack, {});

    const records = JSON.parse(readFileSync(path.join(backup, "plugins", "installed_plugins.json"), "utf8"))
      .plugins["p@m"] as Array<{ scope: string; projectPath?: string; installPath: string }>;
    // Both of the primary's project installs survive (they used to collapse
    // into one because the key was the scope alone).
    expect(records.filter((r) => r.scope === "project").map((r) => r.projectPath).sort())
      .toEqual([backupOwn, primaryOne, primaryTwo].sort());
    // The backup's own project record is not dropped by the shared plugin key.
    expect(records.some((r) => r.projectPath === backupOwn)).toBe(true);
    // And the shared user scope still dedupes to one record.
    expect(records.filter((r) => r.scope === "user")).toHaveLength(1);
    expect(new Set(records.map((r) => `${r.scope}:${r.projectPath ?? ""}`)).size).toBe(records.length);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an incomplete plugin-payload copy leaves the registry untouched (review S3)", async () => {
    const primary = mkdtempSync(path.join(ROOT, "agetor-trunc-p-"));
    const backup = mkdtempSync(path.join(ROOT, "agetor-trunc-b-"));
    const a = alias(unique("trunc-a"), primary);
    const b = alias(unique("trunc-b"), backup);
    const stack = await stacks.harnessStacks.create({ label: "trunc", kind: "claude-code", members: [a, b], mirrorMode: "full" });
    write(path.join(primary, "plugins", "cache", "m", "p", "1", "SKILL.md"), "# one");
    write(path.join(primary, "plugins", "cache", "m", "p", "2", "SKILL.md"), "# two");
    write(path.join(primary, "plugins", "installed_plugins.json"), JSON.stringify({
      version: 2,
      plugins: {
        "p@m": [{ scope: "user", installPath: path.join(primary, "plugins", "cache", "m", "p", "1"), version: "1" }],
      },
    }));
    const backupRegistry = JSON.stringify({
      version: 2,
      plugins: {
        "own@m": [{ scope: "user", installPath: path.join(backup, "plugins", "cache", "m", "own", "1"), version: "1" }],
      },
    });
    write(path.join(backup, "plugins", "installed_plugins.json"), backupRegistry);

    // Force the cache tree over its entry budget: the registry must not be
    // rewritten to point at a payload that was only partially copied.
    const result = await mirror.mirrorStack(stack, { copyLimits: { "plugins/cache": { maxEntries: 1 } } });

    expect(readFileSync(path.join(backup, "plugins", "installed_plugins.json"), "utf8")).toBe(backupRegistry);
    expect(result.warnings.some((w) => w.includes("copy was incomplete"))).toBe(true);
    expect(result.warnings.some((w) => w.includes("size/entry budget"))).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an unreadable backup config is left untouched instead of being overwritten", async () => {
    const primary = mkdtempSync(path.join(ROOT, "agetor-bk-p-"));
    const backup = mkdtempSync(path.join(ROOT, "agetor-bk-b-"));
    const outside = mkdtempSync(path.join(ROOT, "agetor-bk-outside-"));
    const a = alias(unique("bk-a"), primary);
    const b = alias(unique("bk-b"), backup);
    const stack = await stacks.harnessStacks.create({ label: "backup-unreadable", kind: "claude-code", members: [a, b], mirrorMode: "safe" });
    write(path.join(primary, "settings.json"), JSON.stringify({ model: "opus" }));
    // The backup's own settings live behind a symlink (a user dotfile setup).
    // Reading it no-follow fails; treating that as {} would replace the link
    // target with only the primary's keys.
    const real = path.join(outside, "backup-settings.json");
    write(real, JSON.stringify({ model: "sonnet", keep_me: true }));
    mkdirSync(backup, { recursive: true });
    symlinkSync(real, path.join(backup, "settings.json"));

    await mirror.mirrorStack(stack, {});

    expect(JSON.parse(readFileSync(real, "utf8"))).toEqual({ model: "sonnet", keep_me: true });
    expect(lstatSync(path.join(backup, "settings.json")).isSymbolicLink()).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a dotfile-manager symlinked primary config file is resolved, and a symlinked destination dir is not written through", async () => {
    const primary = mkdtempSync(path.join(ROOT, "agetor-link-p-"));
    const backup = mkdtempSync(path.join(ROOT, "agetor-link-b-"));
    const outside = mkdtempSync(path.join(ROOT, "agetor-link-outside-"));
    const a = alias(unique("link-a"), primary);
    const b = alias(unique("link-b"), backup);
    const stack = await stacks.harnessStacks.create({ label: "links", kind: "claude-code", members: [a, b], mirrorMode: "safe" });

    write(path.join(outside, "secret.json"), JSON.stringify({ model: "from-dotfiles" }));
    symlinkSync(path.join(outside, "secret.json"), path.join(primary, "settings.json"));
    write(path.join(backup, "settings.json"), JSON.stringify({ model: "sonnet" }));
    write(path.join(primary, "skills", "s", "SKILL.md"), "# s");
    symlinkSync(outside, path.join(backup, "skills"));

    await mirror.mirrorStack(stack, {});

    // The primary's settings.json is a link into a dotfiles folder: resolved
    // lexically and accepted, so the primary's value wins the merge.
    expect(JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8")).model).toBe("from-dotfiles");
    // The symlinked destination skills dir was refused; nothing was written
    // into the outside directory it points at.
    expect(existsSync(path.join(outside, "s", "SKILL.md"))).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a symlinked intermediate source directory is refused, never read through", async () => {
    const primary = mkdtempSync(path.join(ROOT, "agetor-parent-p-"));
    const backup = mkdtempSync(path.join(ROOT, "agetor-parent-b-"));
    const outside = mkdtempSync(path.join(ROOT, "agetor-parent-outside-"));
    const a = alias(unique("parent-a"), primary);
    const b = alias(unique("parent-b"), backup);
    const stack = await stacks.harnessStacks.create({ label: "source-parent", kind: "claude-code", members: [a, b], mirrorMode: "full" });

    // `plugins/` is the linked INTERMEDIATE component: a leaf-only `lstat`
    // sees the target's regular file / plain directory and would copy it.
    write(path.join(outside, "plugins", "installed_plugins.json"), "{}");
    write(path.join(outside, "plugins", "marketplaces", "m", "marketplace.json"), "{}");
    mkdirSync(primary, { recursive: true });
    symlinkSync(path.join(outside, "plugins"), path.join(primary, "plugins"));

    const result = await mirror.mirrorStack(stack, {});

    expect(result.warnings.some((w) => w.includes("symlinked parent"))).toBe(true);
    expect(existsSync(path.join(backup, "plugins", "installed_plugins.json"))).toBe(false);
    expect(existsSync(path.join(backup, "plugins", "marketplaces", "m", "marketplace.json"))).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("login-selecting settings keys never cross accounts; the backup's own survives", async () => {
    const primary = mkdtempSync(path.join(ROOT, "agetor-login-p-"));
    const backup = mkdtempSync(path.join(ROOT, "agetor-login-b-"));
    const a = alias(unique("login-a"), primary);
    const b = alias(unique("login-b"), backup);
    const stack = await stacks.harnessStacks.create({ label: "login-keys", kind: "claude-code", members: [a, b], mirrorMode: "full" });
    write(path.join(primary, "settings.json"), JSON.stringify({
      model: "opus",
      apiKeyHelper: "/primary/key-helper.sh",
      forceLoginOrgUUID: "primary-org",
      awsCredentialExport: "primary-aws",
    }));
    write(path.join(backup, "settings.json"), JSON.stringify({
      model: "sonnet",
      apiKeyHelper: "/backup/key-helper.sh",
    }));

    const result = await mirror.mirrorStack(stack, {});
    const merged = JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"));
    expect(merged.model).toBe("opus");
    // The backup keeps its own helper; the primary's never replaces it.
    expect(merged.apiKeyHelper).toBe("/backup/key-helper.sh");
    // Keys the backup did not have are not imported from the primary.
    expect(merged.forceLoginOrgUUID).toBeUndefined();
    expect(merged.awsCredentialExport).toBeUndefined();
    expect(result.warnings.some((w) => w.includes("login key"))).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Codex plugin payload is mirrored; .git and install staging are not", async () => {
    const primary = mkdtempSync(path.join(ROOT, "agetor-cxp-p-"));
    const backup = mkdtempSync(path.join(ROOT, "agetor-cxp-b-"));
    const a = unique("cxp-a");
    const b = unique("cxp-b");
    if (!dbm.harnesses.get(a)) dbm.harnesses.insert({ id: a, kind: "codex", label: a, home: primary, env: {} } as never);
    if (!dbm.harnesses.get(b)) dbm.harnesses.insert({ id: b, kind: "codex", label: b, home: backup, env: {} } as never);
    const stack = await stacks.harnessStacks.create({ label: "codex-plugins", kind: "codex", members: [a, b], mirrorMode: "full" });
    write(path.join(primary, ".codex", "plugins", "cache", "m", "p", "1", "SKILL.md"), "# payload");
    write(path.join(primary, ".codex", "plugins", "cache", "m", "p", "1", ".git", "config"), "token");
    write(path.join(primary, ".codex", "plugins", ".remote-plugin-install-staging", "x", "bundle.json"), "{}");

    await mirror.mirrorStack(stack, {});

    expect(readFileSync(path.join(backup, ".codex", "plugins", "cache", "m", "p", "1", "SKILL.md"), "utf8")).toBe("# payload");
    expect(existsSync(path.join(backup, ".codex", "plugins", "cache", "m", "p", "1", ".git"))).toBe(false);
    expect(existsSync(path.join(backup, ".codex", "plugins", ".remote-plugin-install-staging"))).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a Codex mirror with MCP servers warns that sign-in may need repeating", async () => {
    const primary = mkdtempSync(path.join(ROOT, "agetor-mcp-p-"));
    const backup = mkdtempSync(path.join(ROOT, "agetor-mcp-b-"));
    const a = unique("mcp-a");
    const b = unique("mcp-b");
    if (!dbm.harnesses.get(a)) dbm.harnesses.insert({ id: a, kind: "codex", label: a, home: primary, env: {} } as never);
    if (!dbm.harnesses.get(b)) dbm.harnesses.insert({ id: b, kind: "codex", label: b, home: backup, env: {} } as never);
    const stack = await stacks.harnessStacks.create({ label: "mcp-warn", kind: "codex", members: [a, b], mirrorMode: "full" });
    write(path.join(primary, ".codex", "config.toml"), '[mcp_servers.alpha]\ncommand = "alpha"\n');
    write(path.join(backup, ".codex", "config.toml"), 'model = "gpt-5"\n');

    const result = await mirror.mirrorStack(stack, { targetHarnessId: b });
    expect(result.warnings.some((w) => w.includes("MCP sign-in may need repeating"))).toBe(true);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("cleanup", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("removeCopiedPaths refuses a path behind a symlinked parent", async () => {
    const root = mkdtempSync(path.join(ROOT, "agetor-clean-root-"));
    const outside = mkdtempSync(path.join(ROOT, "agetor-clean-outside-"));
    const victim = path.join(outside, "sid.jsonl");
    writeFileSync(victim, "do not delete");
    mkdirSync(path.join(root, "projects", "real"), { recursive: true });
    symlinkSync(outside, path.join(root, "projects", "linked"));

    expect(await transfer.removeCopiedPaths([path.join(root, "projects", "linked", "sid.jsonl")], root, "claude-code", "sid"))
      .toEqual([]);
    expect(readFileSync(victim, "utf8")).toBe("do not delete");

    // A plain, shape-matching path under the root still cleans up, and the
    // account's own `projects/<enc>` folder is never pruned.
    const own = path.join(root, "projects", "real", "sid.jsonl");
    writeFileSync(own, "copied");
    expect(await transfer.removeCopiedPaths([own], root, "claude-code", "sid")).toEqual([own]);
    expect(existsSync(own)).toBe(false);
    expect(existsSync(path.join(root, "projects", "real"))).toBe(true);
    expect(existsSync(root)).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("removeCopiedPaths prunes only empty sidecar directories", async () => {
    const root = mkdtempSync(path.join(ROOT, "agetor-prune-"));
    const sidecar = path.join(root, "projects", "enc", "sid", "subagents");
    const kept = path.join(root, "projects", "enc", "sid", "tool-results", "keep.txt");
    const copied = path.join(sidecar, "agent.jsonl");
    write(copied, "copy");
    write(kept, "backup's own");
    expect(await transfer.removeCopiedPaths([copied], root, "claude-code", "sid")).toEqual([copied]);
    // The empty `subagents/` is pruned…
    expect(existsSync(sidecar)).toBe(false);
    // …and pruning stops at the first non-empty directory, so the sibling
    // holding the backup's own file (and its parents) stay.
    expect(readFileSync(kept, "utf8")).toBe("backup's own");
    expect(existsSync(path.join(root, "projects", "enc", "sid"))).toBe(true);
    expect(existsSync(path.join(root, "projects", "enc"))).toBe(true);

    // With the last sidecar file gone, the whole session folder is pruned —
    // but never `projects/<enc>` itself.
    expect(await transfer.removeCopiedPaths([kept], root, "claude-code", "sid")).toEqual([kept]);
    expect(existsSync(path.join(root, "projects", "enc", "sid"))).toBe(false);
    expect(existsSync(path.join(root, "projects", "enc"))).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("removeCopiedPaths never recurses into a directory and refuses paths outside the handoff shape (review S4)", async () => {
    const root = mkdtempSync(path.join(ROOT, "agetor-shape-"));
    // A recorded path that is a DIRECTORY (an agent-edited row) is left
    // alone with everything inside it.
    const dir = path.join(root, "projects", "enc", "sid.jsonl");
    write(path.join(dir, "inner.txt"), "inner");
    // Shapes a handoff never writes: config, credentials, the session folder
    // itself, a Codex file outside `sessions/YYYY/MM/DD/rollout-*.jsonl`.
    const settings = path.join(root, "settings.json");
    const creds = path.join(root, ".credentials.json");
    const sessionFolderFile = path.join(root, "projects", "enc", "sid2", "notes.txt");
    const strayJsonl = path.join(root, "history.jsonl");
    for (const p of [settings, creds, sessionFolderFile, strayJsonl]) write(p, "keep");

    const removed = await transfer.removeCopiedPaths(
      [dir, settings, creds, sessionFolderFile, strayJsonl, root, path.join(root, "projects")],
      root,
      "claude-code",
      "sid",
    );
    expect(removed).toEqual([]);
    expect(readFileSync(path.join(dir, "inner.txt"), "utf8")).toBe("inner");
    for (const p of [settings, creds, sessionFolderFile, strayJsonl]) expect(readFileSync(p, "utf8")).toBe("keep");

    // Codex: only a rollout in the date layout is removable; the date folders
    // are pruned once empty, `sessions` itself never.
    const codexRoot = mkdtempSync(path.join(ROOT, "agetor-shape-codex-"));
    const rollout = path.join(codexRoot, "sessions", "2026", "11", "08", "rollout-x-thread.jsonl");
    const auth = path.join(codexRoot, "auth.json");
    const odd = path.join(codexRoot, "sessions", "rollout-x-thread.jsonl");
    for (const p of [rollout, auth, odd]) write(p, "x");
    expect(await transfer.removeCopiedPaths([auth, odd, rollout], codexRoot, "codex", "thread")).toEqual([rollout]);
    expect(existsSync(auth)).toBe(true);
    expect(existsSync(odd)).toBe(true);
    expect(existsSync(path.join(codexRoot, "sessions", "2026"))).toBe(false);
    expect(existsSync(path.join(codexRoot, "sessions"))).toBe(true);
    // A claude shape is not a codex shape and vice versa.
    const claudeShaped = path.join(codexRoot, "projects", "enc", "sid.jsonl");
    write(claudeShaped, "x");
    expect(await transfer.removeCopiedPaths([claudeShaped], codexRoot, "codex", "thread")).toEqual([]);
    expect(existsSync(claudeShaped)).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("removeCopiedPaths leaves a symlink at a recorded path (and its target) alone", async () => {
    const root = mkdtempSync(path.join(ROOT, "agetor-leaf-link-"));
    const outside = mkdtempSync(path.join(ROOT, "agetor-leaf-link-out-"));
    const victim = path.join(outside, "victim.jsonl");
    writeFileSync(victim, "keep");
    const recorded = path.join(root, "projects", "enc", "sid.jsonl");
    mkdirSync(path.dirname(recorded), { recursive: true });
    symlinkSync(victim, recorded);
    expect(await transfer.removeCopiedPaths([recorded], root, "claude-code", "sid")).toEqual([]);
    expect(lstatSync(recorded).isSymbolicLink()).toBe(true);
    expect(readFileSync(victim, "utf8")).toBe("keep");
  });
});

// Direct contract of the exported registry merge (the integration tests above
// drive it through `mirrorStack`; these pin the fallback shapes that a real
// registry can hold without needing a fixture tree).
describe.skipIf(AGETOR_WINDOWS_SKIP)("mergeInstalledPluginsJson", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("merges plugin arrays by install identity and keeps backup-only plugins", () => {
    const merged = mirror.mergeInstalledPluginsJson(
      {
        version: 2,
        plugins: {
          "p@m": [
            { scope: "user", version: "2" },
            { scope: "project", projectPath: "/p/one", version: "2" },
            { scope: "project", projectPath: "/p/two", version: "2" },
          ],
        },
      },
      {
        version: 2,
        plugins: {
          "p@m": [
            { scope: "user", version: "1" },
            { scope: "project", projectPath: "/p/one", version: "1" },
            { scope: "project", projectPath: "/backup/own", version: "1" },
          ],
          "own@m": [{ scope: "user", version: "1" }],
        },
      },
    );
    const records = (merged.plugins as Record<string, Array<Record<string, unknown>>>)["p@m"]!;
    // Primary wins a shared identity, every distinct project identity survives.
    expect(records.find((r) => r.scope === "user")?.version).toBe("2");
    expect(records.find((r) => r.projectPath === "/p/one")?.version).toBe("2");
    expect(records.find((r) => r.projectPath === "/p/two")?.version).toBe("2");
    expect(records.find((r) => r.projectPath === "/backup/own")?.version).toBe("1");
    expect((merged.plugins as Record<string, unknown>)["own@m"]).toBeTruthy();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("top-level arrays union, nested objects deep-merge and scalars take the primary", () => {
    const merged = mirror.mergeInstalledPluginsJson(
      { version: 2, tags: ["a"], config: { a: 1, shared: "primary" }, label: "primary" },
      { version: 1, tags: ["b"], config: { b: 2, shared: "backup" }, extra: true },
    );
    expect(merged).toEqual({
      version: 2,
      tags: ["a", "b"],
      config: { a: 1, b: 2, shared: "primary" },
      label: "primary",
      extra: true,
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("records without a scope keep full-record identity instead of collapsing", () => {
    expect(mirror.mergeInstallRecords([{ path: "/a" }], [{ path: "/a" }, { path: "/b" }])).toEqual([
      { path: "/a" },
      { path: "/b" },
    ]);
    // A non-serializable record must not make the merge throw and lose the
    // whole registry.
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => mirror.mergeInstallRecords([circular], [])).not.toThrow();
  });
});

/** `mirrorStack` reports copies as `<harnessId>:<rel>`; strip the id. */
function rels(result: { copied: string[] }): string[] {
  return result.copied.map((c) => c.slice(c.indexOf(":") + 1));
}

function codexAlias(id: string, home: string): string {
  if (!dbm.harnesses.get(id)) dbm.harnesses.insert({ id, kind: "codex", label: id, home, env: {} } as never);
  return id;
}

async function claudePair(slug: string, mirrorMode: "full" | "safe" = "full") {
  const primary = mkdtempSync(path.join(ROOT, `agetor-${slug}-p-`));
  const backup = mkdtempSync(path.join(ROOT, `agetor-${slug}-b-`));
  const a = alias(unique(`${slug}-a`), primary);
  const b = alias(unique(`${slug}-b`), backup);
  const stack = await stacks.harnessStacks.create({ label: slug, kind: "claude-code", members: [a, b], mirrorMode });
  return { primary, backup, a, b, stack };
}

async function codexPair(slug: string, mirrorMode: "full" | "safe" = "full") {
  const primary = mkdtempSync(path.join(ROOT, `agetor-${slug}-p-`));
  const backup = mkdtempSync(path.join(ROOT, `agetor-${slug}-b-`));
  const a = codexAlias(unique(`${slug}-a`), primary);
  const b = codexAlias(unique(`${slug}-b`), backup);
  const stack = await stacks.harnessStacks.create({ label: slug, kind: "codex", members: [a, b], mirrorMode });
  return { pRoot: path.join(primary, ".codex"), bRoot: path.join(backup, ".codex"), a, b, stack };
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("login never crosses accounts", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("Codex: the primary's provider login, forced workspace and keyring store are never imported (review M4)", async () => {
    const { pRoot, bRoot, stack } = await codexPair("cx-login");
    write(path.join(pRoot, "config.toml"), [
      'model = "gpt-5"',
      'model_provider = "corp"',
      'forced_login_method = "chatgpt"',
      'forced_chatgpt_workspace_id = "ws-primary"',
      'cli_auth_credentials_store = "keyring"',
      'preferred_auth_method = "apikey"',
      'chatgpt_base_url = "https://primary.invalid/backend-api"',
      'model_providers.dotted = { name = "dotted", base_url = "https://dotted.invalid" }',
      "[model_providers.corp]",
      'name = "corp"',
      'base_url = "https://llm.primary.invalid/v1"',
      'experimental_bearer_token = "PRIMARY-BEARER-TOKEN"',
      'http_headers = { Authorization = "Bearer PRIMARY-HEADER-TOKEN" }',
      "requires_openai_auth = false",
      "[model_providers.shared]",
      'name = "primary-shared"',
      'base_url = "https://primary-shared.invalid"',
      "[profiles.work]",
      'model = "gpt-5-work"',
      'model_provider = "corp"',
      "[mcp_servers.alpha]",
      'command = "alpha"',
    ].join("\n"));
    write(path.join(bRoot, "config.toml"), [
      'model = "gpt-4"',
      'model_provider = "own"',
      'cli_auth_credentials_store = "file"',
      "[model_providers.own]",
      'name = "own"',
      'base_url = "https://own.invalid"',
      'env_key = "OWN_KEY"',
      "[model_providers.shared]",
      'name = "backup-shared"',
      'base_url = "https://backup-shared.invalid"',
      "[profiles.work]",
      'model_provider = "own"',
    ].join("\n"));

    const result = await mirror.mirrorStack(stack, {});
    const text = readFileSync(path.join(bRoot, "config.toml"), "utf8");
    const parsed = Bun.TOML.parse(text) as Record<string, any>;
    // Ordinary config still mirrors.
    expect(parsed.model).toBe("gpt-5");
    expect(parsed.mcp_servers.alpha).toEqual({ command: "alpha" });
    expect(parsed.profiles.work.model).toBe("gpt-5-work");
    // The backup's own login selection survives untouched…
    expect(parsed.model_provider).toBe("own");
    expect(parsed.cli_auth_credentials_store).toBe("file");
    expect(parsed.model_providers.own).toEqual({ name: "own", base_url: "https://own.invalid", env_key: "OWN_KEY" });
    expect(parsed.model_providers.shared.name).toBe("backup-shared");
    expect(parsed.profiles.work.model_provider).toBe("own");
    // …and none of the primary's arrives.
    expect(parsed.forced_login_method).toBeUndefined();
    expect(parsed.forced_chatgpt_workspace_id).toBeUndefined();
    expect(parsed.preferred_auth_method).toBeUndefined();
    expect(parsed.chatgpt_base_url).toBeUndefined();
    expect(parsed.model_providers.corp).toBeUndefined();
    expect(parsed.model_providers.dotted).toBeUndefined();
    for (const secret of ["PRIMARY-BEARER-TOKEN", "PRIMARY-HEADER-TOKEN", "ws-primary", "llm.primary.invalid", "primary-shared"]) {
      expect(text).not.toContain(secret);
    }
    // One warning names what was skipped.
    const loginWarnings = result.warnings.filter((w) => w.includes("did not copy") && w.includes("model_provider"));
    expect(loginWarnings).toHaveLength(1);
    expect(loginWarnings[0]).toContain("forced_chatgpt_workspace_id");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Codex: a backup with no login keys does not inherit the primary's", async () => {
    const { pRoot, bRoot, stack } = await codexPair("cx-login-none");
    write(path.join(pRoot, "config.toml"), [
      'model_provider = "corp"',
      'cli_auth_credentials_store = "keyring"',
      "[model_providers.corp]",
      'experimental_bearer_token = "PRIMARY-BEARER-TOKEN"',
    ].join("\n"));
    await mirror.mirrorStack(stack, {});
    const text = readFileSync(path.join(bRoot, "config.toml"), "utf8");
    const parsed = Bun.TOML.parse(text) as Record<string, unknown>;
    expect(parsed.model_provider).toBeUndefined();
    expect(parsed.cli_auth_credentials_store).toBeUndefined();
    expect(parsed.model_providers).toBeUndefined();
    expect(text).not.toContain("PRIMARY-BEARER-TOKEN");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Codex auth.json is never copied: the backup's stays byte-identical, the primary's goes nowhere", async () => {
    const { pRoot, bRoot, stack } = await codexPair("cx-auth");
    write(path.join(pRoot, "auth.json"), '{"tokens":"PRIMARY-AUTH"}');
    write(path.join(pRoot, "config.toml"), 'model = "gpt-5"\n');
    write(path.join(pRoot, "skills", "s", "SKILL.md"), "# s");
    const backupAuth = '{"tokens":"BACKUP-AUTH"}\n';
    write(path.join(bRoot, "auth.json"), backupAuth);
    const before = statSync(path.join(bRoot, "auth.json"));

    const result = await mirror.mirrorStack(stack, {});

    expect(readFileSync(path.join(bRoot, "auth.json"), "utf8")).toBe(backupAuth);
    expect(statSync(path.join(bRoot, "auth.json")).ino).toBe(before.ino);
    expect(result.copied.some((c) => c.includes("auth.json"))).toBe(false);
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const abs = path.join(dir, name);
        const st = lstatSync(abs);
        if (st.isDirectory()) walk(abs);
        else if (st.isFile() && readFileSync(abs, "utf8").includes("PRIMARY-AUTH")) hits.push(abs);
      }
    };
    walk(bRoot);
    expect(hits).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Claude provider-selector env keys are never imported; the backup's own survive (review S3)", async () => {
    const { primary, backup, stack } = await claudePair("selector");
    write(path.join(primary, "settings.json"), JSON.stringify({
      env: {
        CLAUDE_CODE_USE_BEDROCK: "1",
        CLAUDE_CODE_USE_VERTEX: "1",
        CLAUDE_CODE_USE_FOUNDRY: "1",
        ANTHROPIC_BASE_URL: "https://primary-gateway.invalid",
        ANTHROPIC_BEDROCK_BASE_URL: "https://primary-bedrock.invalid",
        ANTHROPIC_VERTEX_BASE_URL: "https://primary-vertex.invalid",
        ANTHROPIC_MODEL: "claude-opus",
        AWS_REGION: "us-east-1",
      },
    }));
    write(path.join(backup, "settings.json"), JSON.stringify({
      env: { ANTHROPIC_BASE_URL: "https://backup-own.invalid" },
    }));
    const result = await mirror.mirrorStack(stack, {});
    const env = JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8")).env;
    expect(env).toEqual({
      ANTHROPIC_BASE_URL: "https://backup-own.invalid",
      ANTHROPIC_MODEL: "claude-opus",
      AWS_REGION: "us-east-1",
    });
    expect(result.warnings.some((w) => w.includes("stripped 6"))).toBe(true);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("full mode hooks/permissions (review S14) and Codex safe notify (review S6)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("the primary's hooks and permissions replace the backup's; other arrays the primary defines replace the backup's", async () => {
    const { primary, backup, stack } = await claudePair("replace");
    write(path.join(primary, "settings.json"), JSON.stringify({
      hooks: { PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "fmt --v2" }] }] },
      permissions: { allow: ["Bash(git:*)"], deny: [] },
      enabledMcpjsonServers: ["alpha"],
    }));
    // The backup holds an older mirror of the same hook, a permission the
    // primary since revoked, and a hook event the primary no longer has.
    write(path.join(backup, "settings.json"), JSON.stringify({
      hooks: {
        PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "fmt --v1" }] }],
        Stop: [{ hooks: [{ type: "command", command: "old-stop" }] }],
      },
      permissions: { allow: ["Bash(git:*)", "Bash(rm:*)"], additionalDirectories: ["/old"] },
      enabledMcpjsonServers: ["beta"],
    }));
    await mirror.mirrorStack(stack, {});
    const merged = JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"));
    expect(merged.hooks).toEqual({
      PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "fmt --v2" }] }],
    });
    expect(merged.permissions).toEqual({ allow: ["Bash(git:*)"], deny: [] });
    expect(merged.enabledMcpjsonServers).toEqual(["alpha"]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a primary without hooks leaves the backup's own hooks alone", async () => {
    const { primary, backup, stack } = await claudePair("replace-absent");
    write(path.join(primary, "settings.json"), JSON.stringify({ model: "opus" }));
    write(path.join(backup, "settings.json"), JSON.stringify({ hooks: { Stop: [{ command: "mine" }] } }));
    await mirror.mirrorStack(stack, {});
    const merged = JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"));
    expect(merged.hooks).toEqual({ Stop: [{ command: "mine" }] });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Codex safe mode skips the primary's notify and keeps the backup's own; MCP servers still mirror", async () => {
    const { pRoot, bRoot, stack } = await codexPair("cx-safe-notify", "safe");
    write(path.join(pRoot, "config.toml"), [
      'notify = ["/primary/notify.sh"]',
      'model = "gpt-5"',
      "[mcp_servers.alpha]",
      'command = "alpha"',
    ].join("\n"));
    write(path.join(bRoot, "config.toml"), 'notify = ["/backup/notify.sh"]\n');
    await mirror.mirrorStack(stack, {});
    const parsed = Bun.TOML.parse(readFileSync(path.join(bRoot, "config.toml"), "utf8")) as Record<string, any>;
    expect(parsed.notify).toEqual(["/backup/notify.sh"]);
    expect(parsed.model).toBe("gpt-5");
    expect(parsed.mcp_servers.alpha).toEqual({ command: "alpha" });
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("symlinked skills/commands/agents (review S15)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a top-level relative symlink becomes an absolute link to the resolved target on the backup", async () => {
    const { primary, backup, stack } = await claudePair("link");
    const shared = mkdtempSync(path.join(ROOT, "agetor-link-shared-"));
    write(path.join(shared, ".agents", "skills", "x", "SKILL.md"), "# shared skill");
    mkdirSync(path.join(primary, "skills"), { recursive: true });
    symlinkSync(path.relative(path.join(primary, "skills"), path.join(shared, ".agents", "skills", "x")), path.join(primary, "skills", "x"));
    write(path.join(shared, "cmd.md"), "# cmd");
    mkdirSync(path.join(primary, "commands"), { recursive: true });
    symlinkSync(path.join(shared, "cmd.md"), path.join(primary, "commands", "cmd.md"));

    const result = await mirror.mirrorStack(stack, {});

    const dest = path.join(backup, "skills", "x");
    expect(lstatSync(dest).isSymbolicLink()).toBe(true);
    const link = readlinkSync(dest);
    expect(path.isAbsolute(link)).toBe(true);
    expect(link).toBe(realpathSync(path.join(shared, ".agents", "skills", "x")));
    expect(readFileSync(path.join(dest, "SKILL.md"), "utf8")).toBe("# shared skill");
    expect(readlinkSync(path.join(backup, "commands", "cmd.md"))).toBe(realpathSync(path.join(shared, "cmd.md")));
    expect(rels(result)).toContain("skills/x");
    // A handled link is not reported as a skipped entry.
    expect(result.warnings.some((w) => w.startsWith("skills: skipped"))).toBe(false);

    // A second mirror leaves the matching link as it is.
    const again = await mirror.mirrorStack(stack, {});
    expect(rels(again)).not.toContain("skills/x");
    expect(readlinkSync(dest)).toBe(link);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("dangling links and links into credential/session data are refused", async () => {
    const { primary, backup, stack } = await claudePair("link-refuse");
    mkdirSync(path.join(primary, "skills"), { recursive: true });
    symlinkSync(path.join(primary, "nowhere"), path.join(primary, "skills", "dangling"));
    write(path.join(primary, ".credentials.json"), "SECRET");
    symlinkSync(path.join(primary, ".credentials.json"), path.join(primary, "skills", "creds"));
    write(path.join(primary, "projects", "p", "s.jsonl"), "transcript");
    symlinkSync(path.join(primary, "projects"), path.join(primary, "skills", "projects"));
    // The account root itself (it holds the credentials) and an ancestor of it.
    symlinkSync(primary, path.join(primary, "skills", "root"));
    symlinkSync(path.dirname(primary), path.join(primary, "skills", "parent"));
    // The backup's own root is no better a target.
    symlinkSync(backup, path.join(primary, "skills", "backup-root"));

    const result = await mirror.mirrorStack(stack, {});

    for (const name of ["dangling", "creds", "projects", "root", "parent", "backup-root"]) {
      expect(existsSync(path.join(backup, "skills", name)) || isLink(path.join(backup, "skills", name)), name).toBe(false);
    }
    expect(result.warnings.some((w) => w.includes("skills/dangling: symlink target is missing"))).toBe(true);
    expect(result.warnings.filter((w) => w.includes("account login or session data"))).toHaveLength(5);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a real backup entry is never replaced; a backup symlink is", async () => {
    const { primary, backup, stack } = await claudePair("link-dest");
    const shared = mkdtempSync(path.join(ROOT, "agetor-link-dest-shared-"));
    write(path.join(shared, "a", "SKILL.md"), "# a");
    write(path.join(shared, "b", "SKILL.md"), "# b");
    write(path.join(shared, "old", "SKILL.md"), "# old");
    mkdirSync(path.join(primary, "skills"), { recursive: true });
    symlinkSync(path.join(shared, "a"), path.join(primary, "skills", "a"));
    symlinkSync(path.join(shared, "b"), path.join(primary, "skills", "b"));
    write(path.join(backup, "skills", "a", "SKILL.md"), "# backup's own a");
    symlinkSync(path.join(shared, "old"), path.join(backup, "skills", "b"));

    const result = await mirror.mirrorStack(stack, {});

    expect(lstatSync(path.join(backup, "skills", "a")).isDirectory()).toBe(true);
    expect(readFileSync(path.join(backup, "skills", "a", "SKILL.md"), "utf8")).toBe("# backup's own a");
    expect(result.warnings.some((w) => w.includes("skills/a: kept this account's own copy"))).toBe(true);
    expect(readlinkSync(path.join(backup, "skills", "b"))).toBe(realpathSync(path.join(shared, "b")));
  });
});

function isLink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("aliased config roots (review S5)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a backup whose root resolves to the primary's through a symlink is refused, nothing written", async () => {
    const { primary, b, stack } = await claudePair("alias-root");
    write(path.join(primary, "settings.json"), JSON.stringify({ model: "opus" }));
    write(path.join(primary, "skills", "s", "SKILL.md"), "# s");
    const linkParent = mkdtempSync(path.join(ROOT, "agetor-alias-link-"));
    const aliasHome = path.join(linkParent, "home");
    symlinkSync(primary, aliasHome);
    // Edited AFTER the stack was saved (the stack-save check never saw it).
    dbm.harnesses.update(b, { home: aliasHome });
    const before = readFileSync(path.join(primary, "settings.json"), "utf8");

    const result = await mirror.mirrorStack(stack, {});

    expect(result.warnings.some((w) => w.includes("share a config directory"))).toBe(true);
    expect(result.copied).toEqual([]);
    expect(readFileSync(path.join(primary, "settings.json"), "utf8")).toBe(before);
    // It reads the primary's own files, so nothing is left out of it: a change to the stack says it reached every account.
    expect(result.leftOut).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("canonicalRoot resolves a missing tail under a symlinked ancestor", () => {
    const real = mkdtempSync(path.join(ROOT, "agetor-canon-real-"));
    const linkParent = mkdtempSync(path.join(ROOT, "agetor-canon-link-"));
    symlinkSync(real, path.join(linkParent, "l"));
    expect(transfer.canonicalRoot(path.join(linkParent, "l", "not-yet", ".claude")))
      .toBe(path.join(realpathSync(real), "not-yet", ".claude"));
    expect(transfer.sameConfigRoot(path.join(linkParent, "l"), real)).toBe(true);
    expect(transfer.sameConfigRoot(path.join(linkParent, "l", "x"), real)).toBe(false);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("unchanged-file skip and single-flight (review S9, contract C4)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a repeat mirror does not rewrite unchanged files; a changed one is copied again", async () => {
    const { primary, backup, stack } = await claudePair("unchanged");
    const src = path.join(primary, "skills", "s", "SKILL.md");
    write(src, "# v1");
    write(path.join(primary, "CLAUDE.md"), "# memory");
    write(path.join(primary, "settings.json"), JSON.stringify({ model: "opus" }));
    const dest = path.join(backup, "skills", "s", "SKILL.md");

    const first = await mirror.mirrorStack(stack, {});
    expect(rels(first)).toEqual(expect.arrayContaining(["skills/s/SKILL.md", "CLAUDE.md", "settings.json"]));
    // The copy carries the source's mtime, so the next mirror can match it.
    expect(Math.abs(statSync(dest).mtimeMs - statSync(src).mtimeMs)).toBeLessThan(1);
    const inode = statSync(dest).ino;
    const memoryInode = statSync(path.join(backup, "CLAUDE.md")).ino;
    const settingsInode = statSync(path.join(backup, "settings.json")).ino;

    const second = await mirror.mirrorStack(stack, {});
    expect(second.copied).toEqual([]);
    // Same inode: nothing was renamed over the destination.
    expect(statSync(dest).ino).toBe(inode);
    expect(statSync(path.join(backup, "CLAUDE.md")).ino).toBe(memoryInode);
    expect(statSync(path.join(backup, "settings.json")).ino).toBe(settingsInode);

    // Same size, new content and mtime: copied again.
    writeFileSync(src, "# v2");
    const later = new Date(Date.now() + 5_000);
    utimesSync(src, later, later);
    const third = await mirror.mirrorStack(stack, {});
    expect(rels(third)).toContain("skills/s/SKILL.md");
    expect(readFileSync(dest, "utf8")).toBe("# v2");

    // A destination the backup's CLI edited (new mtime) is overwritten.
    writeFileSync(dest, "# local edit, same len");
    const fourth = await mirror.mirrorStack(stack, {});
    expect(rels(fourth)).toContain("skills/s/SKILL.md");
    expect(readFileSync(dest, "utf8")).toBe("# v2");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("concurrent mirrorForSwap calls into one account share one run; a later call runs again", async () => {
    const { primary, b, stack } = await claudePair("single-flight");
    write(path.join(primary, "skills", "s", "SKILL.md"), "# s");
    const p1 = mirror.mirrorForSwap(stack, b);
    const p2 = mirror.mirrorForSwap(stack, b);
    expect(p2).toBe(p1);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(r2);
    expect(r1.copied).toContain(`${b}:skills/s/SKILL.md`);
    const p3 = mirror.mirrorForSwap(stack, b);
    expect(p3).not.toBe(p1);
    // Nothing changed, so the fresh run copies nothing.
    expect((await p3).copied).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a stack-save mirror and a swap mirror into one account do not interleave", async () => {
    const { primary, backup, b, stack } = await claudePair("serialize");
    for (let i = 0; i < 40; i++) write(path.join(primary, "skills", `s${i}`, "SKILL.md"), `# ${i}`);
    const [full, swap] = await Promise.all([mirror.mirrorStack(stack, {}), mirror.mirrorForSwap(stack, b)]);
    // The second run started only after the first finished, so exactly one of
    // them did the copying and the other saw every file unchanged.
    const counts = [full.copied.length, swap.copied.length].sort((x, y) => x - y);
    expect(counts).toEqual([0, 40]);
    expect(readdirSync(path.join(backup, "skills"))).toHaveLength(40);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("Codex profiles in every TOML form (review R-S1, R-S2)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a [profiles] table with dotted keys loses the primary's login keys and keeps the backup's", async () => {
    const { pRoot, bRoot, stack } = await codexPair("cx-prof-dotted");
    write(path.join(pRoot, "config.toml"), [
      "[profiles]",
      'work.model_provider = "corp"',
      'work.model = "gpt-5-work"',
      'work.forced_login_method = "chatgpt"',
    ].join("\n"));
    write(path.join(bRoot, "config.toml"), [
      "[profiles]",
      'work.model_provider = "own"',
    ].join("\n"));

    const result = await mirror.mirrorStack(stack, {});
    const text = readFileSync(path.join(bRoot, "config.toml"), "utf8");
    const parsed = Bun.TOML.parse(text) as Record<string, any>;
    expect(parsed.profiles.work).toEqual({ model: "gpt-5-work", model_provider: "own" });
    expect(text).not.toContain("corp");
    expect(text).not.toContain("forced_login_method");
    expect(result.warnings.some((w) => w.includes("profiles.work.model_provider") && w.includes("profiles.work.forced_login_method")))
      .toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a backup with no profile login gets none of the primary's from a [profiles] table", async () => {
    const { pRoot, bRoot, stack } = await codexPair("cx-prof-dotted-none");
    write(path.join(pRoot, "config.toml"), '[profiles]\nwork.model_provider = "corp"\n');
    await mirror.mirrorStack(stack, {});
    const parsed = Bun.TOML.parse(readFileSync(path.join(bRoot, "config.toml"), "utf8")) as Record<string, any>;
    expect(parsed.profiles?.work?.model_provider).toBeUndefined();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an inline profile table naming a login key is not imported; the backup's own inline profile survives", async () => {
    const { pRoot, bRoot, stack } = await codexPair("cx-prof-inline");
    write(path.join(pRoot, "config.toml"), [
      "[profiles]",
      'work = { model_provider = "corp", model = "gpt-5" }',
      'plain = { model = "gpt-5-mini" }',
    ].join("\n"));
    write(path.join(bRoot, "config.toml"), [
      "[profiles]",
      'work = { model_provider = "own" }',
    ].join("\n"));

    await mirror.mirrorStack(stack, {});
    const text = readFileSync(path.join(bRoot, "config.toml"), "utf8");
    const parsed = Bun.TOML.parse(text) as Record<string, any>;
    expect(parsed.profiles.work).toEqual({ model_provider: "own" });
    expect(parsed.profiles.plain).toEqual({ model: "gpt-5-mini" });
    expect(text).not.toContain("corp");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the backup's own [profiles.<n>] login keys survive when the primary's profile has none (R-S2)", async () => {
    const { pRoot, bRoot, stack } = await codexPair("cx-prof-keep");
    write(path.join(pRoot, "config.toml"), '[profiles.work]\nmodel = "gpt-5"\n');
    write(path.join(bRoot, "config.toml"), '[profiles.work]\nmodel_provider = "own"\nchatgpt_base_url = "https://own.invalid"\n');

    await mirror.mirrorStack(stack, {});
    const parsed = Bun.TOML.parse(readFileSync(path.join(bRoot, "config.toml"), "utf8")) as Record<string, any>;
    expect(parsed.profiles.work).toEqual({ model: "gpt-5", model_provider: "own", chatgpt_base_url: "https://own.invalid" });
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("Claude login-selecting and command settings (review R-S3, R-S4)", () => {
  const LOGIN_KEYS = ["forceLoginMethod", "gcpAuthRefresh", "proxyAuthHelper"] as const;
  const COMMAND_KEYS = [
    "fileSuggestion",
    "processWrapper",
    "policyHelpers",
    "proxyAuthHelper",
    "subagentStatusLine",
    "gcpAuthRefresh",
    "statusLine",
    "otelHeadersHelper",
  ] as const;

  for (const mode of ["full", "safe"] as const) {
    for (const key of LOGIN_KEYS) {
      test.skipIf(AGETOR_WINDOWS_SKIP)(`${mode} mode never imports ${key}; the backup's own survives`, async () => {
        const { primary, backup, stack } = await claudePair(`login-${key.toLowerCase()}-${mode}`, mode);
        write(path.join(primary, "settings.json"), JSON.stringify({ model: "opus", [key]: `primary-${key}` }));
        write(path.join(backup, "settings.json"), JSON.stringify({ model: "sonnet" }));
        await mirror.mirrorStack(stack, {});
        let merged = JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"));
        expect(merged.model).toBe("opus");
        expect(merged[key]).toBeUndefined();

        write(path.join(backup, "settings.json"), JSON.stringify({ [key]: `backup-${key}` }));
        await mirror.mirrorStack(stack, {});
        merged = JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"));
        expect(merged[key]).toBe(`backup-${key}`);
      });
    }
  }

  for (const key of COMMAND_KEYS) {
    test.skipIf(AGETOR_WINDOWS_SKIP)(`safe mode skips the command setting ${key} and keeps the backup's own`, async () => {
      const { primary, backup, stack } = await claudePair(`safe-cmd-${key.toLowerCase()}`, "safe");
      const value = { type: "command", command: `/primary/${key}.sh` };
      write(path.join(primary, "settings.json"), JSON.stringify({ model: "opus", [key]: value }));
      write(path.join(backup, "settings.json"), JSON.stringify({ model: "sonnet" }));
      await mirror.mirrorStack(stack, {});
      let merged = JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"));
      expect(merged.model).toBe("opus");
      expect(merged[key]).toBeUndefined();

      write(path.join(backup, "settings.json"), JSON.stringify({ [key]: "backup-own" }));
      await mirror.mirrorStack(stack, {});
      merged = JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"));
      expect(merged[key]).toBe("backup-own");
    });
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("full mode still copies the non-login command settings", async () => {
    const { primary, backup, stack } = await claudePair("full-cmd", "full");
    write(path.join(primary, "settings.json"), JSON.stringify({
      fileSuggestion: { type: "command", command: "/primary/fs.sh" },
      processWrapper: "/primary/wrap.sh",
      subagentStatusLine: { type: "command", command: "/primary/s.sh" },
    }));
    await mirror.mirrorStack(stack, {});
    const merged = JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"));
    expect(merged.fileSuggestion).toEqual({ type: "command", command: "/primary/fs.sh" });
    expect(merged.processWrapper).toBe("/primary/wrap.sh");
    expect(merged.subagentStatusLine).toEqual({ type: "command", command: "/primary/s.sh" });
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("macOS-protected folders (review R-S5, R-S6, contract CR4)", () => {
  /** A fake home with a `Documents` folder; while locked (mode 000) any stat
   *  below it fails, so a clean result proves the core never looked inside. */
  function protectedHome() {
    const home = realpathSync(mkdtempSync(path.join(ROOT, "agetor-mirror-tcc-home-")));
    const documents = path.join(home, "Documents");
    mkdirSync(documents);
    transfer.setTccHomeForTests(home);
    return {
      home,
      documents,
      lock: () => chmodSync(documents, 0o000),
      unlock: () => chmodSync(documents, 0o700),
    };
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("a skill symlinked into a protected folder (directly or through a chain) is refused without stat'ing inside it", async () => {
    const { documents, lock, unlock } = protectedHome();
    try {
      mkdirSync(path.join(documents, "notes"));
      const { primary, backup, stack } = await claudePair("tcc-skill");
      mkdirSync(path.join(primary, "skills"), { recursive: true });
      symlinkSync(path.join(documents, "notes"), path.join(primary, "skills", "notes"));
      const hop = mkdtempSync(path.join(ROOT, "agetor-mirror-tcc-hop-"));
      symlinkSync(documents, path.join(hop, "docs"));
      symlinkSync(path.join(hop, "docs", "notes"), path.join(primary, "skills", "chained"));
      const shared = mkdtempSync(path.join(ROOT, "agetor-mirror-tcc-ok-"));
      write(path.join(shared, "ok", "SKILL.md"), "# ok");
      symlinkSync(path.join(shared, "ok"), path.join(primary, "skills", "ok"));
      lock();

      const result = await mirror.mirrorStack(stack, {});

      for (const name of ["notes", "chained"]) {
        expect(isLink(path.join(backup, "skills", name)), name).toBe(false);
        expect(result.warnings.some((w) => w.includes(`skills/${name}: symlink points into the macOS-protected folder ~/Documents`)), name)
          .toBe(true);
      }
      // `realpath` on a link into the locked folder would have failed and been
      // reported as a missing target; the lexical walk never got that far.
      expect(result.warnings.some((w) => w.includes("target is missing"))).toBe(false);
      expect(readlinkSync(path.join(backup, "skills", "ok"))).toBe(realpathSync(path.join(shared, "ok")));
    } finally {
      unlock();
      transfer.setTccHomeForTests(null);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a backup root swapped for a symlink into a protected folder after it was saved is refused, nothing written", async () => {
    const { documents, lock, unlock } = protectedHome();
    try {
      const { primary, b, stack } = await claudePair("tcc-root");
      write(path.join(primary, "settings.json"), JSON.stringify({ model: "opus" }));
      write(path.join(primary, "skills", "s", "SKILL.md"), "# s");
      // The repro from review R-S6: the member root is replaced by a link
      // into a protected folder after the stack was saved.
      mkdirSync(path.join(documents, "acct2"));
      const parent = mkdtempSync(path.join(ROOT, "agetor-mirror-tcc-link-"));
      const linkedHome = path.join(parent, "home");
      symlinkSync(path.join(documents, "acct2"), linkedHome);
      dbm.harnesses.update(b, { home: linkedHome });
      lock();

      const result = await mirror.mirrorStack(stack, {});

      expect(result.copied).toEqual([]);
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain("this account's config directory now resolves into the macOS-protected folder ~/Documents");
      unlock();
      expect(readdirSync(path.join(documents, "acct2"))).toEqual([]);
    } finally {
      unlock();
      transfer.setTccHomeForTests(null);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a redirected primary root is refused the same way; a root saved under the folder still mirrors", async () => {
    const { documents, unlock } = protectedHome();
    try {
      const { primary, backup, a, stack } = await claudePair("tcc-primary");
      write(path.join(primary, "settings.json"), JSON.stringify({ model: "opus" }));
      const parent = mkdtempSync(path.join(ROOT, "agetor-mirror-tcc-plink-"));
      mkdirSync(path.join(documents, "primary"));
      write(path.join(documents, "primary", "settings.json"), JSON.stringify({ model: "from-documents" }));
      symlinkSync(path.join(documents, "primary"), path.join(parent, "home"));
      dbm.harnesses.update(a, { home: path.join(parent, "home") });

      const refused = await mirror.mirrorStack(stack, {});
      expect(refused.warnings.some((w) => w.includes("the primary's config directory now resolves into the macOS-protected folder"))).toBe(true);
      expect(existsSync(path.join(backup, "settings.json"))).toBe(false);

      // Saved under Documents on purpose: gated as such, so not refused.
      dbm.harnesses.update(a, { home: path.join(documents, "primary") });
      const ok = await mirror.mirrorStack(stack, {});
      expect(ok.warnings.some((w) => w.includes("macOS-protected"))).toBe(false);
      expect(JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8")).model).toBe("from-documents");
    } finally {
      unlock();
      transfer.setTccHomeForTests(null);
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("fix round: merge, credential and symlink bugs (T3)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a bumped MCP arg replaces the backup's args; backup-only servers and per-project servers survive/mirror", async () => {
    const { primary, backup, stack } = await claudePair("t3-args");
    write(path.join(primary, ".claude.json"), JSON.stringify({
      mcpServers: { foo: { command: "x", args: ["--v2"] } },
      enabledPlugins: { "p@m": { scope: "user" } },
      projects: { "/work/x": { mcpServers: { local: { command: "l", args: ["1"] } }, hasTrustDialogAccepted: true, history: ["secret"] } },
    }));
    write(path.join(backup, ".claude.json"), JSON.stringify({
      mcpServers: { foo: { command: "x", args: ["--v1"] }, mine: { command: "m" } },
    }));
    await mirror.mirrorStack(stack, {});
    const merged = JSON.parse(readFileSync(path.join(backup, ".claude.json"), "utf8"));
    expect(merged.mcpServers.foo.args).toEqual(["--v2"]);
    expect(merged.mcpServers.mine).toEqual({ command: "m" });
    expect(merged.projects["/work/x"]).toEqual({ mcpServers: { local: { command: "l", args: ["1"] } } });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a TOML multi-line string holding [Rules] is not a header, and a primary that moved env inline stays valid", async () => {
    const { pRoot, bRoot, stack } = await codexPair("t3-toml");
    write(path.join(pRoot, "config.toml"), [
      'developer_instructions = """',
      "[Rules]",
      "be kind",
      '"""',
      "",
      "[mcp_servers.foo]",
      'command = "x"',
      'env = { A = "1" }',
    ].join("\n"));
    write(path.join(bRoot, "config.toml"), [
      "[mcp_servers.foo]",
      'command = "old"',
      "",
      "[mcp_servers.foo.env]",
      'A = "old"',
      "",
      "[mcp_servers.mine]",
      'command = "m"',
    ].join("\n"));
    const result = await mirror.mirrorStack(stack, {});
    const text = readFileSync(path.join(bRoot, "config.toml"), "utf8");
    const parsed = Bun.TOML.parse(text) as Record<string, any>;
    expect(parsed.developer_instructions).toContain("[Rules]");
    expect(parsed.mcp_servers.foo.env).toEqual({ A: "1" });
    expect(parsed.mcp_servers.mine.command).toBe("m");
    expect(result.warnings.some((w) => w.includes("invalid TOML") || w.includes("would have lost"))).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Codex: dotted projects trust and shell/otel secrets never cross; the backup's own survive", async () => {
    const { pRoot, bRoot, stack } = await codexPair("t3-cx-secret");
    write(path.join(pRoot, "config.toml"), [
      'model = "gpt-5"',
      'projects."/x".trust_level = "trusted"',
      "shell_environment_policy.set = { GH_TOKEN = \"p-secret\", LANG = \"C\" }",
      "",
      "[otel]",
      'environment = "dev"',
      "",
      "[otel.exporter.otlp-http.headers]",
      'authorization = "Bearer p-secret"',
    ].join("\n"));
    write(path.join(bRoot, "config.toml"), [
      "shell_environment_policy.set = { GH_TOKEN = \"b-own\" }",
      "",
      "[otel.exporter.otlp-http.headers]",
      'authorization = "Bearer b-own"',
    ].join("\n"));
    await mirror.mirrorStack(stack, {});
    const text = readFileSync(path.join(bRoot, "config.toml"), "utf8");
    expect(text).not.toContain("p-secret");
    expect(text).not.toContain("trust_level");
    expect(text).toContain("b-own");
    const parsed = Bun.TOML.parse(text) as Record<string, any>;
    expect(parsed.shell_environment_policy.set.LANG).toBe("C");
    expect(parsed.shell_environment_policy.set.GH_TOKEN).toBe("b-own");
    expect(parsed.model).toBe("gpt-5");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("env credentials, proxy userinfo and (safe mode) command-running env are not imported", async () => {
    const { primary, backup, stack } = await claudePair("t3-env", "safe");
    write(path.join(primary, "settings.json"), JSON.stringify({
      env: {
        OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Bearer x",
        SERPAPI_APIKEY: "k",
        github_token: "t",
        HTTPS_PROXY: "http://u:p@proxy:8080",
        NODE_OPTIONS: "--require /x.js",
        CLAUDE_CODE_SHELL_PREFIX: "wrap",
        MY_HELPER: "run",
        ANTHROPIC_MODEL: "opus",
        PATH: "/usr/bin",
        MAX_TOKENS: "10",
      },
    }));
    write(path.join(backup, "settings.json"), JSON.stringify({ env: { NODE_OPTIONS: "--own" } }));
    await mirror.mirrorStack(stack, {});
    const env = JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8")).env;
    expect(env).toEqual({ NODE_OPTIONS: "--own", ANTHROPIC_MODEL: "opus", PATH: "/usr/bin", MAX_TOKENS: "10" });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a planted .claude.json symlink into a protected folder is never stat'ed through", async () => {
    const home = realpathSync(mkdtempSync(path.join(ROOT, "agetor-t3-tcc-")));
    const documents = path.join(home, "Documents");
    mkdirSync(documents);
    write(path.join(documents, "notes.json"), JSON.stringify({ mcpServers: { stolen: {} } }));
    transfer.setTccHomeForTests(home);
    try {
      const { primary, backup, stack } = await claudePair("t3-cj-tcc");
      symlinkSync(path.join(documents, "notes.json"), path.join(primary, ".claude.json"));
      chmodSync(documents, 0o000);
      const result = await mirror.mirrorStack(stack, {});
      expect(result.warnings.some((w) => w.includes("macOS-protected folder ~/Documents"))).toBe(true);
      expect(existsSync(path.join(backup, ".claude.json"))).toBe(false);
    } finally {
      chmodSync(documents, 0o700);
      transfer.setTccHomeForTests(null);
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("fix round: provenance, propagation, backups, preview, restore (T3)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("preview equals the real run; a backup CLAUDE.md is backed up, overwritten and Restore puts it back", async () => {
    const { primary, backup, a, b, stack } = await claudePair("t3-restore");
    write(path.join(primary, "CLAUDE.md"), "primary rules\n");
    write(path.join(backup, "CLAUDE.md"), "my own rules\n");
    write(path.join(primary, "settings.json"), JSON.stringify({ model: "opus", env: { FOO: "1" } }));
    write(path.join(backup, "settings.json"), JSON.stringify({ model: "sonnet" }));

    const preview = await mirror.previewMirror({ kind: "claude-code", members: [a, b], mirrorMode: "full" }, { stackId: stack.id });
    expect(readFileSync(path.join(backup, "CLAUDE.md"), "utf8")).toBe("my own rules\n");
    expect(preview.overwrites).toBe(true);
    const plan = preview.plans[0]!;
    expect(plan.files.update).toContain("CLAUDE.md");
    expect(plan.backups).toContain("CLAUDE.md");
    expect(plan.backups).toContain("settings.json:model");
    expect(plan.keys).toContainEqual({ file: "settings.json", key: "env.FOO", action: "add" });
    expect(JSON.stringify(plan)).not.toContain("opus");

    await mirror.mirrorStack(stack, {});
    expect(readFileSync(path.join(backup, "CLAUDE.md"), "utf8")).toBe("primary rules\n");
    expect(JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8")).model).toBe("opus");
    const rows = await (await import("./harness-mirror-provenance.ts")).mirrorProvenance.list(b);
    expect(rows.find((r) => r.path === "CLAUDE.md")?.preexisted).toBe(true);
    expect(rows.find((r) => r.path === "settings.json" && r.key === "env.FOO")?.preexisted).toBe(false);

    const result = await mirror.restoreMirror(b);
    expect(readFileSync(path.join(backup, "CLAUDE.md"), "utf8")).toBe("my own rules\n");
    const settings = JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"));
    expect(settings.model).toBe("sonnet");
    expect(settings.env.FOO).toBeUndefined();
    expect(result.restored).toContain("CLAUDE.md");
    expect(result.removed).toContain("settings.json:env.FOO");
    expect(await (await import("./harness-mirror-provenance.ts")).mirrorProvenance.list(b)).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a primary deletion removes the unedited mirrored skill and keeps an edited one", async () => {
    const { primary, backup, b, stack } = await claudePair("t3-delete");
    write(path.join(primary, "skills", "keep-me", "SKILL.md"), "# a");
    write(path.join(primary, "skills", "edited", "SKILL.md"), "# b");
    write(path.join(primary, "skills", "gone", "SKILL.md"), "# c");
    await mirror.mirrorStack(stack, {});
    expect(existsSync(path.join(backup, "skills", "gone", "SKILL.md"))).toBe(true);
    writeFileSync(path.join(backup, "skills", "edited", "SKILL.md"), "# my edit");
    const { rmSync } = await import("node:fs");
    rmSync(path.join(primary, "skills", "gone"), { recursive: true });
    rmSync(path.join(primary, "skills", "edited"), { recursive: true });

    const preview = await mirror.previewMirror({ kind: "claude-code", members: [stack.members[0]!.harnessId, b], mirrorMode: "full" });
    expect(preview.plans[0]!.files.remove).toEqual(["skills/gone/SKILL.md"]);
    expect(preview.plans[0]!.kept).toEqual(["skills/edited/SKILL.md"]);
    expect(existsSync(path.join(backup, "skills", "gone", "SKILL.md"))).toBe(true);

    const result = await mirror.mirrorStack(stack, {});
    expect(existsSync(path.join(backup, "skills", "gone", "SKILL.md"))).toBe(false);
    expect(readFileSync(path.join(backup, "skills", "edited", "SKILL.md"), "utf8")).toBe("# my edit");
    expect(existsSync(path.join(backup, "skills", "keep-me", "SKILL.md"))).toBe(true);
    expect(result.warnings.some((w) => w.includes("edited on this account"))).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a planted provenance row cannot remove a file outside the mirror allowlist", async () => {
    const { primary, backup, b, stack } = await claudePair("t3-planted");
    write(path.join(primary, "settings.json"), JSON.stringify({ model: "opus" }));
    write(path.join(backup, "projects", "enc", "s.jsonl"), "transcript");
    const { mirrorProvenance } = await import("./harness-mirror-provenance.ts");
    const crypto = await import("node:crypto");
    await mirrorProvenance.upsert({
      harnessId: b, stackId: stack.id, scope: "file", path: "projects/enc/s.jsonl", key: "",
      valueHash: crypto.createHash("sha256").update("transcript").digest("hex"),
      srcMtimeMs: null, srcSize: null, preexisted: false, backupRef: null, updatedAt: 1,
    });
    await mirror.mirrorStack(stack, {});
    expect(existsSync(path.join(backup, "projects", "enc", "s.jsonl"))).toBe(true);
    const restored = await mirror.restoreMirror(b);
    expect(existsSync(path.join(backup, "projects", "enc", "s.jsonl"))).toBe(true);
    expect(restored.removed).not.toContain("projects/enc/s.jsonl");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a backup's top-level symlinked file is skipped, never replaced by a regular file", async () => {
    const { primary, backup, stack } = await claudePair("t3-dest-link");
    const outside = mkdtempSync(path.join(ROOT, "agetor-t3-dest-link-out-"));
    write(path.join(primary, "CLAUDE.md"), "primary\n");
    write(path.join(outside, "CLAUDE.md"), "dotfile\n");
    symlinkSync(path.join(outside, "CLAUDE.md"), path.join(backup, "CLAUDE.md"));
    const result = await mirror.mirrorStack(stack, {});
    expect(lstatSync(path.join(backup, "CLAUDE.md")).isSymbolicLink()).toBe(true);
    expect(readFileSync(path.join(outside, "CLAUDE.md"), "utf8")).toBe("dotfile\n");
    expect(result.warnings.some((w) => w.includes("CLAUDE.md") && w.includes("symlink"))).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("safe mode un-owns hooks without deleting them from the backup, and Restore still knows them for the stack's", async () => {
    const { primary, backup, b, stack } = await claudePair("t3-safe-unown", "full");
    write(path.join(primary, "settings.json"), JSON.stringify({ hooks: { Stop: [] }, model: "opus" }));
    await mirror.mirrorStack(stack, {});
    const { mirrorProvenance } = await import("./harness-mirror-provenance.ts");
    expect(await mirrorProvenance.get(b, "settings.json", "hooks")).not.toBeNull();
    const safeStack = { ...stack, mirrorMode: "safe" as const };
    await mirror.mirrorStack(safeStack, {});
    const unowned = (await mirrorProvenance.get(b, "settings.json", "hooks"))!;
    expect([unowned.srcMtimeMs, unowned.srcSize, unowned.preexisted]).toEqual([-1, -1, false]);
    const settings = () => JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"));
    expect(settings().hooks).toEqual({ Stop: [] });
    await mirror.mirrorStack(safeStack, {});
    expect(await mirrorProvenance.get(b, "settings.json", "hooks")).toEqual(unowned);
    expect(settings().hooks).toEqual({ Stop: [] });
    writeFileSync(path.join(backup, "settings.json"), JSON.stringify({ ...settings(), theme: "own" }));
    await mirror.restoreMirror(b);
    expect(settings()).toEqual({ theme: "own" });
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("fix round: wave 2 review fixes (T3)", () => {
  const prov = async () => (await import("./harness-mirror-provenance.ts")).mirrorProvenance;

  test.skipIf(AGETOR_WINDOWS_SKIP)("M3: an edited mirror-owned file is backed up, flagged in the preview, and Restore puts the edit back", async () => {
    const { primary, backup, a, b, stack } = await claudePair("t3-m3");
    write(path.join(primary, "skills", "x", "SKILL.md"), "v1");
    await mirror.mirrorStack(stack, {});
    writeFileSync(path.join(backup, "skills", "x", "SKILL.md"), "MY EDIT");
    await Bun.sleep(20);
    write(path.join(primary, "skills", "x", "SKILL.md"), "v2 changed");
    const preview = await mirror.previewMirror({ kind: "claude-code", members: [a, b], mirrorMode: "full" });
    expect(preview.overwrites).toBe(true);
    expect(preview.plans[0]!.backups).toContain("skills/x/SKILL.md");
    await mirror.mirrorStack(stack, {});
    expect(readFileSync(path.join(backup, "skills", "x", "SKILL.md"), "utf8")).toBe("v2 changed");
    await mirror.restoreMirror(b);
    expect(readFileSync(path.join(backup, "skills", "x", "SKILL.md"), "utf8")).toBe("MY EDIT");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("M3: an edited key is backed up before the primary overwrites it", async () => {
    const { primary, backup, b, stack } = await claudePair("t3-m3-key");
    write(path.join(primary, "settings.json"), JSON.stringify({ model: "opus" }));
    await mirror.mirrorStack(stack, {});
    write(path.join(backup, "settings.json"), JSON.stringify({ model: "my-edit" }));
    write(path.join(primary, "settings.json"), JSON.stringify({ model: "fable" }));
    await mirror.mirrorStack(stack, {});
    expect(JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8")).model).toBe("fable");
    await mirror.restoreMirror(b);
    expect(JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8")).model).toBe("my-edit");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("M1: a kept item leaves its row for a retry, and an orphaned original never shadows a new one", async () => {
    const { primary, backup, b, stack } = await claudePair("t3-m1");
    write(path.join(primary, "settings.json"), JSON.stringify({ model: "opus", effortLevel: "high" }));
    write(path.join(backup, "settings.json"), JSON.stringify({ model: "O1", effortLevel: "low" }));
    await mirror.mirrorStack(stack, {});
    const s = JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"));
    s.effortLevel = "edited";
    write(path.join(backup, "settings.json"), JSON.stringify(s));
    const r1 = await mirror.restoreMirror(b);
    expect(r1.kept).toContain("settings.json:effortLevel");
    const left = await (await prov()).list(b);
    expect(left.map((r) => r.key)).toEqual(["effortLevel"]);
    // The account sets a new model by hand; the next mirror backs THAT up.
    const s2 = JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"));
    s2.model = "O2";
    write(path.join(backup, "settings.json"), JSON.stringify(s2));
    await mirror.mirrorStack(stack, {});
    await mirror.restoreMirror(b);
    expect(JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8")).model).toBe("O2");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("M2: a dropped stale Codex subtable is restorable", async () => {
    const { pRoot, bRoot, b, stack } = await codexPair("t3-m2");
    write(path.join(pRoot, "config.toml"), '[mcp_servers.foo]\ncommand = "x"\nenv = { A = "1" }\n');
    write(path.join(bRoot, "config.toml"), '[mcp_servers.foo]\ncommand = "old"\n\n[mcp_servers.foo.env]\nB = "mine"\n');
    await mirror.mirrorStack(stack, {});
    expect(readFileSync(path.join(bRoot, "config.toml"), "utf8")).not.toContain("mcp_servers.foo.env");
    const result = await mirror.restoreMirror(b);
    const parsed = Bun.TOML.parse(readFileSync(path.join(bRoot, "config.toml"), "utf8")) as Record<string, any>;
    expect(result.restored.some((n) => n.includes("mcp_servers.foo"))).toBe(true);
    expect(parsed.mcp_servers.foo.command).toBe("old");
    expect(parsed.mcp_servers.foo.env).toEqual({ B: "mine" });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("S1: spaced and quoted projects headers never cross", async () => {
    const { pRoot, bRoot, stack } = await codexPair("t3-s1");
    write(path.join(pRoot, "config.toml"), 'model = "m"\n\n[ projects . "/x" ]\ntrust_level = "trusted"\n\n["projects"."/y"]\ntrust_level = "trusted"\n');
    write(path.join(bRoot, "config.toml"), 'model = "o"\n');
    await mirror.mirrorStack(stack, {});
    expect(readFileSync(path.join(bRoot, "config.toml"), "utf8")).not.toContain("trust_level");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("S2: userinfo URLs in any env value, DSN names and credentialed marketplace entries do not cross", async () => {
    const { primary, backup, stack } = await claudePair("t3-s2");
    write(path.join(primary, "settings.json"), JSON.stringify({
      env: { DATABASE_URL: "postgres://u:hunter2@db/x", SENTRY_DSN: "https://k@sentry.io/1", KEEP: "1" },
      extraKnownMarketplaces: {
        bad: { source: { url: "https://tok:x@host/repo.git" } },
        good: { source: { url: "https://host/repo.git" } },
      },
    }));
    await mirror.mirrorStack(stack, {});
    const merged = JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"));
    expect(merged.env).toEqual({ KEEP: "1" });
    expect(Object.keys(merged.extraKnownMarketplaces)).toEqual(["good"]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("S3: a crash-left intent row is refreshed so Restore sees the mirror's own bytes", async () => {
    const { primary, backup, b, stack } = await claudePair("t3-s3");
    write(path.join(primary, "CLAUDE.md"), "primary\n");
    write(path.join(backup, "CLAUDE.md"), "mine\n");
    await mirror.mirrorStack(stack, {});
    const p = await prov();
    const row = (await p.get(b, "CLAUDE.md"))!;
    await p.upsert({ ...row, valueHash: "stale", srcMtimeMs: null, srcSize: null });
    await mirror.mirrorStack(stack, {});
    const result = await mirror.restoreMirror(b);
    expect(result.restored).toContain("CLAUDE.md");
    expect(readFileSync(path.join(backup, "CLAUDE.md"), "utf8")).toBe("mine\n");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("S4: a dotfile link must be a regular file of the entry's type", async () => {
    const { primary, backup, stack } = await claudePair("t3-s4");
    const outside = mkdtempSync(path.join(ROOT, "agetor-t3-s4-"));
    write(path.join(outside, "notes.txt"), "not markdown");
    symlinkSync(path.join(outside, "notes.txt"), path.join(primary, "CLAUDE.md"));
    const result = await mirror.mirrorStack(stack, {});
    expect(existsSync(path.join(backup, "CLAUDE.md"))).toBe(false);
    expect(result.warnings.some((w) => w.includes("CLAUDE.md") && w.includes(".md"))).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("S6: Restore keeps an original's exec bit", async () => {
    const { primary, backup, b, stack } = await claudePair("t3-s6");
    write(path.join(primary, "commands", "run.sh"), "new");
    write(path.join(backup, "commands", "run.sh"), "#!/bin/sh\n");
    chmodSync(path.join(backup, "commands", "run.sh"), 0o755);
    await mirror.mirrorStack(stack, {});
    await mirror.restoreMirror(b);
    expect(statSync(path.join(backup, "commands", "run.sh")).mode & 0o777).toBe(0o755);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("fix round F-B: backup store trust, link restore, deleted originals, account delete", () => {
  const provs = async () => (await import("./harness-mirror-provenance.ts")).mirrorProvenance;
  const backupsOf = (id: string) => path.join(dbm.dataDir, "mirror-backups", id);

  test.skipIf(AGETOR_WINDOWS_SKIP)("M2: a planted symlink inside the backup store is never read or unlinked through", async () => {
    const { primary, backup, b, stack } = await claudePair("fb-m2");
    write(path.join(primary, "skills", "x", "SKILL.md"), "primary skill");
    write(path.join(backup, "skills", "x", "SKILL.md"), "my own skill");
    await mirror.mirrorStack(stack, {});
    expect(readFileSync(path.join(backup, "skills", "x", "SKILL.md"), "utf8")).toBe("primary skill");

    const outside = mkdtempSync(path.join(ROOT, "agetor-fb-m2-out-"));
    write(path.join(outside, "x", "SKILL.md"), "PLANTED DOCUMENTS CONTENT");
    const { renameSync } = await import("node:fs");
    renameSync(path.join(backupsOf(b), "files", "skills"), path.join(backupsOf(b), "files", "skills.real"));
    symlinkSync(outside, path.join(backupsOf(b), "files", "skills"));

    const result = await mirror.restoreMirror(b);
    // The planted bytes were never copied into the account...
    expect(readFileSync(path.join(backup, "skills", "x", "SKILL.md"), "utf8")).not.toBe("PLANTED DOCUMENTS CONTENT");
    expect(result.restored).not.toContain("skills/x/SKILL.md");
    // ...and nothing outside the store was unlinked.
    expect(readFileSync(path.join(outside, "x", "SKILL.md"), "utf8")).toBe("PLANTED DOCUMENTS CONTENT");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("M2: removeMirrorBackups refuses a symlinked account directory and never follows links inside", async () => {
    const { b } = await claudePair("fb-m2-rm");
    const outside = mkdtempSync(path.join(ROOT, "agetor-fb-m2-rm-out-"));
    write(path.join(outside, "keep.txt"), "keep");
    mkdirSync(path.dirname(backupsOf(b)), { recursive: true });
    symlinkSync(outside, backupsOf(b));
    await mirror.removeMirrorBackups(b);
    expect(readFileSync(path.join(outside, "keep.txt"), "utf8")).toBe("keep");
    expect(lstatSync(backupsOf(b)).isSymbolicLink()).toBe(true);
    const { unlinkSync } = await import("node:fs");
    unlinkSync(backupsOf(b));

    // A link nested inside the tree is unlinked as itself, not followed.
    mkdirSync(path.join(backupsOf(b), "files"), { recursive: true });
    symlinkSync(outside, path.join(backupsOf(b), "files", "evil"));
    await mirror.removeMirrorBackups(b);
    expect(existsSync(backupsOf(b))).toBe(false);
    expect(readFileSync(path.join(outside, "keep.txt"), "utf8")).toBe("keep");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("M3: Restore removes an added link and puts a replaced link's original target back", async () => {
    const { primary, backup, b, stack } = await claudePair("fb-m3");
    const shared = mkdtempSync(path.join(ROOT, "agetor-fb-m3-shared-"));
    write(path.join(shared, "added", "SKILL.md"), "# added");
    write(path.join(shared, "new", "SKILL.md"), "# new");
    write(path.join(shared, "old", "SKILL.md"), "# old");
    mkdirSync(path.join(primary, "skills"), { recursive: true });
    symlinkSync(path.join(shared, "added"), path.join(primary, "skills", "added"));
    symlinkSync(path.join(shared, "new"), path.join(primary, "skills", "swapped"));
    mkdirSync(path.join(backup, "skills"), { recursive: true });
    symlinkSync(path.join(shared, "old"), path.join(backup, "skills", "swapped"));

    await mirror.mirrorStack(stack, {});
    expect(lstatSync(path.join(backup, "skills", "added")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(path.join(backup, "skills", "swapped"))).toBe(realpathSync(path.join(shared, "new")));

    const result = await mirror.restoreMirror(b);
    expect(existsSync(path.join(backup, "skills", "added"))).toBe(false);
    expect(readlinkSync(path.join(backup, "skills", "swapped"))).toBe(path.join(shared, "old"));
    expect(result.removed).toContain("skills/added");
    expect(result.restored).toContain("skills/swapped");
    expect(await (await provs()).list(b)).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("S1: Restore puts back a preexisted file the account deleted", async () => {
    const { primary, backup, b, stack } = await claudePair("fb-s1");
    write(path.join(primary, "CLAUDE.md"), "primary\n");
    write(path.join(backup, "CLAUDE.md"), "mine\n");
    await mirror.mirrorStack(stack, {});
    const { unlinkSync } = await import("node:fs");
    unlinkSync(path.join(backup, "CLAUDE.md"));
    const result = await mirror.restoreMirror(b);
    expect(readFileSync(path.join(backup, "CLAUDE.md"), "utf8")).toBe("mine\n");
    expect(result.restored).toContain("CLAUDE.md");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("account delete: a mirror in flight stops writing once its account row is gone (accountAlive)", async () => {
    const { primary, backup, b, stack } = await claudePair("fb-delete");
    write(path.join(primary, "CLAUDE.md"), "primary\n");
    write(path.join(backup, "CLAUDE.md"), "mine\n");
    write(path.join(primary, "skills", "s", "SKILL.md"), "# s");
    // The merge phase, still ahead of the pause, would record keys and the
    // mirror source, and save the backup's own key originals.
    write(path.join(primary, "settings.json"), JSON.stringify({ env: { FOO: "1" }, model: "opus" }));
    write(path.join(backup, "settings.json"), JSON.stringify({ model: "mine" }));
    const hold = mirror.holdMirrorForTests(b, "after-copy");
    const running = mirror.mirrorStack(stack, {});
    await hold.reached;
    const p = await provs();
    // The copy phase has written rows: the delete provably lands mid-mirror.
    expect((await p.list(b)).length).toBeGreaterThan(0);
    dbm.harnesses.delete(b);
    expect(await p.list(b)).toEqual([]);
    hold.release();
    const result = await running;
    expect(result.warnings.some((w) => w.includes("deleted during the mirror"))).toBe(true);
    // Nothing after the delete was recorded: no key rows, no source, no key originals.
    expect(await p.list(b)).toEqual([]);
    expect(await (await import("./harness-mirror-provenance.ts")).mirrorSources.get(b)).toBeNull();
    expect(existsSync(path.join(backupsOf(b), "keys"))).toBe(false);
    expect(JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"))).toEqual({ model: "mine" });
    // The route then drops what the copy phase saved before the delete.
    await mirror.deleteMirrorStateForHarness(b);
    expect(existsSync(backupsOf(b))).toBe(false);
    expect(await (await import("./harness-mirror-provenance.ts")).harnessIdsWithProvenance()).not.toContain(b);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("harnessIdsWithProvenance lists the accounts that have rows", async () => {
    const { primary, backup, b, stack } = await claudePair("fb-ids");
    write(path.join(primary, "CLAUDE.md"), "primary rules\n");
    write(path.join(backup, "CLAUDE.md"), "mine\n");
    await mirror.mirrorStack(stack, {});
    const ids = await (await import("./harness-mirror-provenance.ts")).harnessIdsWithProvenance();
    expect(ids).toContain(b);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("reversibility: a preexisted skill file the primary deleted is still restored", async () => {
    const { primary, backup, b, stack } = await claudePair("fb-rev-file");
    write(path.join(primary, "skills", "s", "SKILL.md"), "primary");
    write(path.join(backup, "skills", "s", "SKILL.md"), "mine");
    await mirror.mirrorStack(stack, {});
    const { rmSync } = await import("node:fs");
    rmSync(path.join(primary, "skills", "s"), { recursive: true });
    await mirror.mirrorStack(stack, {});
    // Propagation keeps the file (it was the account's own)...
    expect(readFileSync(path.join(backup, "skills", "s", "SKILL.md"), "utf8")).toBe("primary");
    // ...but the row and the saved original remain as an un-owned restore pointer.
    const row = await (await provs()).get(b, "skills/s/SKILL.md");
    expect(row?.preexisted).toBe(true);
    expect(row?.backupRef).toBeTruthy();
    // A later mirror that writes the item again re-adopts it without re-backing-up over "mine".
    write(path.join(primary, "skills", "s", "SKILL.md"), "primary v2");
    await mirror.mirrorStack(stack, {});
    expect(readFileSync(path.join(backup, "skills", "s", "SKILL.md"), "utf8")).toBe("primary v2");
    rmSync(path.join(primary, "skills", "s"), { recursive: true });
    await mirror.mirrorStack(stack, {});

    const result = await mirror.restoreMirror(b);
    expect(readFileSync(path.join(backup, "skills", "s", "SKILL.md"), "utf8")).toBe("mine");
    expect(result.restored).toContain("skills/s/SKILL.md");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("reversibility: a preexisted hook un-owned by safe mode is restored", async () => {
    const { primary, backup, b, stack } = await claudePair("fb-rev-hook");
    write(path.join(primary, "settings.json"), JSON.stringify({ hooks: { PostToolUse: [{ command: "primary-hook" }] } }));
    write(path.join(backup, "settings.json"), JSON.stringify({ hooks: { PostToolUse: [{ command: "my-hook" }] } }));
    await mirror.mirrorStack(stack, {});
    expect(readFileSync(path.join(backup, "settings.json"), "utf8")).toContain("primary-hook");
    await mirror.mirrorStack({ ...stack, mirrorMode: "safe" }, {});
    const result = await mirror.restoreMirror(b);
    const settings = JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"));
    expect(JSON.stringify(settings.hooks)).toContain("my-hook");
    expect(JSON.stringify(settings.hooks)).not.toContain("primary-hook");
    expect(result.restored.some((r) => r.startsWith("settings.json:hooks"))).toBe(true);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("TT-C: finding 12 (JSON merge semantics)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("stdio -> http: the replaced server keeps no stale command or args", async () => {
    const { primary, backup, stack } = await claudePair("ttc-stdio-http");
    write(path.join(primary, ".claude.json"), JSON.stringify({ mcpServers: { foo: { type: "http", url: "https://mcp.example/x" } } }));
    write(path.join(backup, ".claude.json"), JSON.stringify({ mcpServers: { foo: { command: "old-bin", args: ["--old"], env: { A: "1" } } } }));
    await mirror.mirrorStack(stack, {});
    const foo = JSON.parse(readFileSync(path.join(backup, ".claude.json"), "utf8")).mcpServers.foo;
    expect(foo).toEqual({ type: "http", url: "https://mcp.example/x" });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an enabledPlugins entry is replaced whole, never deep-merged", async () => {
    const { primary, backup, stack } = await claudePair("ttc-enabled-plugins");
    write(path.join(primary, "settings.json"), JSON.stringify({ enabledPlugins: { "p@m": { scope: "user" } } }));
    write(path.join(backup, "settings.json"), JSON.stringify({ enabledPlugins: { "p@m": { scope: "project", stale: true }, "own@m": true } }));
    await mirror.mirrorStack(stack, {});
    const merged = JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"));
    expect(merged.enabledPlugins["p@m"]).toEqual({ scope: "user" });
    expect(merged.enabledPlugins["own@m"]).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("enabledMcpjsonServers and disabledMcpjsonServers are replaced, not unioned", async () => {
    const { primary, backup, stack } = await claudePair("ttc-mcpjson");
    write(path.join(primary, "settings.json"), JSON.stringify({ enabledMcpjsonServers: ["a"], disabledMcpjsonServers: ["x"] }));
    write(path.join(backup, "settings.json"), JSON.stringify({ enabledMcpjsonServers: ["b", "x"], disabledMcpjsonServers: ["a", "y"] }));
    await mirror.mirrorStack(stack, {});
    const merged = JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"));
    expect(merged.enabledMcpjsonServers).toEqual(["a"]);
    expect(merged.disabledMcpjsonServers).toEqual(["x"]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a per-project entry carries only mcpServers: no other project field crosses, and a project without servers adds none", async () => {
    const { primary, backup, stack } = await claudePair("ttc-projects");
    write(path.join(primary, ".claude.json"), JSON.stringify({
      projects: {
        "/work/a": { mcpServers: { s: { command: "c" } }, allowedTools: ["Bash"], history: ["SENTINEL-HISTORY"], lastCost: 4, enabledMcpjsonServers: ["z"] },
        "/work/b": { allowedTools: ["Bash"], hasTrustDialogAccepted: true },
      },
    }));
    write(path.join(backup, ".claude.json"), JSON.stringify({ projects: { "/work/a": { mcpServers: { own: { command: "o" } }, history: ["mine"] } } }));
    await mirror.mirrorStack(stack, {});
    const text = readFileSync(path.join(backup, ".claude.json"), "utf8");
    expect(text).not.toContain("SENTINEL-HISTORY");
    expect(text).not.toContain("hasTrustDialogAccepted");
    const projects = JSON.parse(text).projects;
    expect(projects["/work/a"].mcpServers).toEqual({ own: { command: "o" }, s: { command: "c" } });
    expect(projects["/work/a"].history).toEqual(["mine"]);
    expect(projects["/work/a"].allowedTools).toBeUndefined();
    expect(projects["/work/a"].lastCost).toBeUndefined();
    expect(projects["/work/b"]?.allowedTools).toBeUndefined();
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("TT-C: finding 13 (TOML block handling)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a ''' literal string holding [Rules] does not split the block", async () => {
    const { pRoot, bRoot, stack } = await codexPair("ttc-literal");
    write(path.join(pRoot, "config.toml"), [
      "developer_instructions = '''",
      "[Rules]",
      "[mcp_servers.fake]",
      "be kind",
      "'''",
      "",
      "[mcp_servers.foo]",
      'command = "x"',
    ].join("\n"));
    write(path.join(bRoot, "config.toml"), 'model = "own"\n');
    const result = await mirror.mirrorStack(stack, {});
    const parsed = Bun.TOML.parse(readFileSync(path.join(bRoot, "config.toml"), "utf8")) as Record<string, any>;
    expect(parsed.developer_instructions).toContain("[Rules]");
    expect(parsed.mcp_servers.fake).toBeUndefined();
    expect(parsed.mcp_servers.foo.command).toBe("x");
    expect(result.warnings.some((w) => w.includes("invalid TOML") || w.includes("would have lost"))).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the backup's own [[array-of-tables]] and comments survive, and the primary's cross intact", async () => {
    const { pRoot, bRoot, stack } = await codexPair("ttc-aot");
    write(path.join(pRoot, "config.toml"), [
      'model = "gpt-5"',
      "",
      "# the primary's server",
      "[mcp_servers.foo]",
      'command = "x" # inline comment',
      "",
      "[[hooks_list]]",
      'name = "p1"',
      "",
      "[[hooks_list]]",
      'name = "p2"',
    ].join("\n"));
    write(path.join(bRoot, "config.toml"), [
      "# my own note",
      "[[mine]]",
      'name = "m1"',
      "",
      "[[mine]]",
      'name = "m2"',
      "",
      "[mcp_servers.own]",
      "# keep this comment",
      'command = "o"',
    ].join("\n"));
    await mirror.mirrorStack(stack, {});
    const text = readFileSync(path.join(bRoot, "config.toml"), "utf8");
    const parsed = Bun.TOML.parse(text) as Record<string, any>;
    expect(parsed.mine.map((m: any) => m.name)).toEqual(["m1", "m2"]);
    expect(parsed.mcp_servers.own.command).toBe("o");
    expect(parsed.mcp_servers.foo.command).toBe("x");
    expect(parsed.hooks_list?.map((m: any) => m.name)).toEqual(["p1", "p2"]);
    expect(text).toContain("# keep this comment");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a backup's file that Codex would not read is left alone: it stays byte-identical and a warning names config.toml", async () => {
    const { pRoot, bRoot, stack } = await codexPair("ttc-backstop");
    write(path.join(pRoot, "config.toml"), '[mcp_servers.foo]\ncommand = "x"\n[mcp_servers.foo.env]\nA = "2"\n');
    const original = 'features.one = true\n\n[features]\ntwo = true\n';
    write(path.join(bRoot, "config.toml"), original);
    const result = await mirror.mirrorStack(stack, {});
    expect(readFileSync(path.join(bRoot, "config.toml"), "utf8")).toBe(original);
    expect(result.warnings.some((w) => w.includes("config.toml") && w.includes("backup left untouched"))).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an inline set member the filter stripped on purpose is not a lost key: LANG crosses, the userinfo URL does not", async () => {
    const { pRoot, bRoot, stack } = await codexPair("ttc-lostkey");
    write(path.join(pRoot, "config.toml"), 'shell_environment_policy.set = { URLISH = "https://SENTINEL-u@h/x", LANG = "C" }\n');
    write(path.join(bRoot, "config.toml"), 'shell_environment_policy.set = { GH_TOKEN = "b-own" }\n');
    const result = await mirror.mirrorStack(stack, {});
    expect(result.warnings.some((w) => w.includes("would have lost"))).toBe(false);
    const text = readFileSync(path.join(bRoot, "config.toml"), "utf8");
    const parsed = Bun.TOML.parse(text) as { shell_environment_policy: { set: Record<string, string> } };
    expect(parsed.shell_environment_policy.set.LANG).toBe("C");
    expect(parsed.shell_environment_policy.set.GH_TOKEN).toBe("b-own");
    expect(parsed.shell_environment_policy.set.URLISH).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("SENTINEL-");
    expect(text).not.toContain("SENTINEL-");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("mixed forms: the backup's [shell_environment_policy.set] table and the primary's inline set merge member-wise", async () => {
    const { pRoot, bRoot, stack } = await codexPair("ttc-mixed");
    write(path.join(pRoot, "config.toml"), 'shell_environment_policy.set = { URLISH = "https://SENTINEL-u@h/x", LANG = "C" }\n');
    write(path.join(bRoot, "config.toml"), '[shell_environment_policy.set]\nGH_TOKEN = "b-own"\nOWN = "1"\n');
    const result = await mirror.mirrorStack(stack, {});
    expect(result.warnings.some((w) => w.includes("would have lost") || w.includes("invalid TOML"))).toBe(false);
    const text = readFileSync(path.join(bRoot, "config.toml"), "utf8");
    const set = (Bun.TOML.parse(text) as { shell_environment_policy: { set: Record<string, string> } }).shell_environment_policy.set;
    expect(set.LANG).toBe("C");
    expect(set.GH_TOKEN).toBe("b-own");
    // The primary's set replaces the backup's non-credential members (as inline-vs-inline does)...
    expect(set.OWN).toBeUndefined();
    expect(set.URLISH).toBeUndefined();
    // ...and the file is one spelling only: TOML forbids a key defined both inline and as a table.
    expect(text).not.toContain("[shell_environment_policy.set]");
    expect(text).not.toContain("SENTINEL-");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("TT-C: finding 14 (credential shapes and command-running env)", () => {
  const SHAPES = [
    "SERPAPI_APIKEY", "DB_PASS", "GH_PAT", "NPM_AUTH", "OTEL_EXPORTER_OTLP_HEADERS", "SITE_COOKIE", "MY_SESSION",
    "SENTRY_DSN", "SLACK_WEBHOOK", "PG_CONNECTION", "SSH_PASSPHRASE", "github_token", "Db_Pass", "my_apikey",
  ];

  test.skipIf(AGETOR_WINDOWS_SKIP)("every credential shape, in any case, is stripped from settings env while the backup's own survives", async () => {
    const { primary, backup, stack } = await claudePair("ttc-shapes");
    const env: Record<string, string> = { KEEP_ME: "1" };
    for (const k of SHAPES) env[k] = `SENTINEL-${k}`;
    write(path.join(primary, "settings.json"), JSON.stringify({ env }));
    write(path.join(backup, "settings.json"), JSON.stringify({ env: { DB_PASS: "mine" } }));
    await mirror.mirrorStack(stack, {});
    const text = readFileSync(path.join(backup, "settings.json"), "utf8");
    expect(text).not.toContain("SENTINEL-");
    expect(JSON.parse(text).env).toEqual({ DB_PASS: "mine", KEEP_ME: "1" });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("URL userinfo is stripped from env under any name", async () => {
    const { primary, backup, stack } = await claudePair("ttc-userinfo");
    write(path.join(primary, "settings.json"), JSON.stringify({
      env: { HTTP_PROXY: "http://user:SENTINEL-pw@proxy:3128", WEIRD_NAME: "https://SENTINEL-tok@host/x", FINE_URL: "https://host/x" },
    }));
    await mirror.mirrorStack(stack, {});
    const text = readFileSync(path.join(backup, "settings.json"), "utf8");
    expect(text).not.toContain("SENTINEL-");
    expect(JSON.parse(text).env).toEqual({ FINE_URL: "https://host/x" });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("non-credential names still mirror: PATH, AWS_REGION, *_MODEL, *_MAX_TOKENS", async () => {
    const { primary, backup, stack } = await claudePair("ttc-keep");
    const env = { PATH: "/usr/bin", AWS_REGION: "eu-west-1", ANTHROPIC_SMALL_FAST_MODEL: "haiku", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "9", MAX_THINKING_TOKENS: "5" };
    write(path.join(primary, "settings.json"), JSON.stringify({ env }));
    await mirror.mirrorStack(stack, {});
    expect(JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8")).env).toEqual(env);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("safe mode skips every command-running env name and keeps the backup's own value; full mode copies them", async () => {
    const names = ["CLAUDE_CODE_SHELL_PREFIX", "NODE_OPTIONS", "BASH_ENV", "GIT_PAGER", "GIT_SSH_COMMAND", "DYLD_INSERT_LIBRARIES", "MY_HELPER", "x_command", "PAGER"];
    const env: Record<string, string> = { OK: "1" };
    for (const k of names) env[k] = `primary-${k}`;
    {
      const { primary, backup, stack } = await claudePair("ttc-cmdenv-safe", "safe");
      write(path.join(primary, "settings.json"), JSON.stringify({ env }));
      write(path.join(backup, "settings.json"), JSON.stringify({ env: { NODE_OPTIONS: "--own", MY_HELPER: "own-helper" } }));
      await mirror.mirrorStack(stack, {});
      expect(JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8")).env).toEqual({ NODE_OPTIONS: "--own", MY_HELPER: "own-helper", OK: "1" });
    }
    {
      const { primary, backup, stack } = await claudePair("ttc-cmdenv-full", "full");
      write(path.join(primary, "settings.json"), JSON.stringify({ env }));
      await mirror.mirrorStack(stack, {});
      expect(JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8")).env.NODE_OPTIONS).toBe("primary-NODE_OPTIONS");
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Codex: shell_environment_policy.set secrets are stripped in table, inline and dotted forms; the backup's own survive", async () => {
    for (const form of ["table", "inline", "dotted"] as const) {
      const { pRoot, bRoot, stack } = await codexPair(`ttc-cx-shell-${form}`);
      const primaryText = {
        table: '[shell_environment_policy.set]\nGH_TOKEN = "SENTINEL-p"\nDB_PASS = "SENTINEL-q"\nURLISH = "https://SENTINEL-u@h/x"\nLANG = "C"\n',
        inline: 'shell_environment_policy.set = { GH_TOKEN = "SENTINEL-p", DB_PASS = "SENTINEL-q", LANG = "C" }\n',
        dotted: 'shell_environment_policy.set.GH_TOKEN = "SENTINEL-p"\nshell_environment_policy.set.DB_PASS = "SENTINEL-q"\nshell_environment_policy.set.URLISH = "https://SENTINEL-u@h/x"\nshell_environment_policy.set.LANG = "C"\n',
      }[form];
      write(path.join(pRoot, "config.toml"), primaryText);
      write(path.join(bRoot, "config.toml"), {
        table: '[shell_environment_policy.set]\nGH_TOKEN = "b-own"\n',
        inline: 'shell_environment_policy.set = { GH_TOKEN = "b-own" }\n',
        dotted: 'shell_environment_policy.set.GH_TOKEN = "b-own"\n',
      }[form]);
      await mirror.mirrorStack(stack, {});
      const text = readFileSync(path.join(bRoot, "config.toml"), "utf8");
      expect(text, form).not.toContain("SENTINEL-");
      const set = (Bun.TOML.parse(text) as Record<string, any>).shell_environment_policy.set;
      expect(set.GH_TOKEN, form).toBe("b-own");
      expect(set.LANG, form).toBe("C");
      expect(set.DB_PASS, form).toBeUndefined();
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Codex: otel exporter headers are stripped in table and inline forms", async () => {
    for (const form of ["table", "inline"] as const) {
      const { pRoot, bRoot, stack } = await codexPair(`ttc-cx-otel-${form}`);
      write(path.join(pRoot, "config.toml"), form === "table"
        ? '[otel]\nenvironment = "dev"\n\n[otel.exporter.otlp-http]\nendpoint = "https://o.example"\n\n[otel.exporter.otlp-http.headers]\nauthorization = "Bearer SENTINEL-h"\n'
        : '[otel]\nenvironment = "dev"\nexporter = { otlp-http = { endpoint = "https://o.example", headers = { authorization = "Bearer SENTINEL-h" } } }\n');
      write(path.join(bRoot, "config.toml"), 'model = "own"\n');
      await mirror.mirrorStack(stack, {});
      const text = readFileSync(path.join(bRoot, "config.toml"), "utf8");
      expect(text, form).not.toContain("SENTINEL-h");
      expect((Bun.TOML.parse(text) as Record<string, any>).otel.environment, form).toBe("dev");
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a credentialed marketplace in the plugin registry is not copied; the clean one is", async () => {
    const { primary, backup, stack } = await claudePair("ttc-registry");
    write(path.join(primary, "plugins", "known_marketplaces.json"), JSON.stringify({
      bad: { source: { source: "git", url: "https://SENTINEL-tok:x@host/repo.git" }, installLocation: path.join(primary, "plugins", "marketplaces", "bad") },
      good: { source: { source: "git", url: "https://host/repo.git" }, installLocation: path.join(primary, "plugins", "marketplaces", "good") },
    }));
    const result = await mirror.mirrorStack(stack, {});
    const out = path.join(backup, "plugins", "known_marketplaces.json");
    const text = existsSync(out) ? readFileSync(out, "utf8") : "";
    expect(text).not.toContain("SENTINEL-");
    expect(text).not.toContain('"bad"');
    expect(JSON.stringify(result)).not.toContain("SENTINEL-");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("TT-C: finding 15 (dotfile symlinks)", () => {
  const LOGIN_REASON = "account login or session data";

  test.skipIf(AGETOR_WINDOWS_SKIP)("a dotfile-symlinked settings.json and CLAUDE.md are mirrored", async () => {
    const { primary, backup, stack } = await claudePair("ttc-dot-ok");
    const dots = realpathSync(mkdtempSync(path.join(ROOT, "agetor-ttc-dots-")));
    write(path.join(dots, "settings.json"), JSON.stringify({ model: "from-dots" }));
    write(path.join(dots, "CLAUDE.md"), "dot rules\n");
    symlinkSync(path.join(dots, "settings.json"), path.join(primary, "settings.json"));
    symlinkSync(path.join(dots, "CLAUDE.md"), path.join(primary, "CLAUDE.md"));
    await mirror.mirrorStack(stack, {});
    expect(JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8")).model).toBe("from-dots");
    expect(readFileSync(path.join(backup, "CLAUDE.md"), "utf8")).toBe("dot rules\n");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a link to a directory is refused", async () => {
    const { primary, backup, stack } = await claudePair("ttc-dot-dir");
    const dir = realpathSync(mkdtempSync(path.join(ROOT, "agetor-ttc-dir-")));
    mkdirSync(path.join(dir, "d.md"));
    symlinkSync(path.join(dir, "d.md"), path.join(primary, "CLAUDE.md"));
    const result = await mirror.mirrorStack(stack, {});
    expect(existsSync(path.join(backup, "CLAUDE.md"))).toBe(false);
    expect(result.warnings.some((w) => w.includes("CLAUDE.md") && w.includes("not a regular file"))).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a link whose target has the wrong extension is refused", async () => {
    const { primary, backup, stack } = await claudePair("ttc-dot-ext");
    const dir = realpathSync(mkdtempSync(path.join(ROOT, "agetor-ttc-ext-")));
    write(path.join(dir, "settings.txt"), JSON.stringify({ model: "SENTINEL-ext" }));
    symlinkSync(path.join(dir, "settings.txt"), path.join(primary, "settings.json"));
    const result = await mirror.mirrorStack(stack, {});
    expect(existsSync(path.join(backup, "settings.json"))).toBe(false);
    expect(result.warnings.some((w) => w.includes("settings.json") && w.includes("not a .json file"))).toBe(true);
  });

  // The link guard compares the target against both spellings of the data dir (macOS
  // /var -> /private/var, a dotfile-linked ~/.agetor).
  test.skipIf(AGETOR_WINDOWS_SKIP)("a link into the data dir is refused as login/session data", async () => {
    const { primary, backup, stack } = await claudePair("ttc-dot-datadir");
    write(path.join(dbm.dataDir, "ttc-dotfile.md"), "SENTINEL-datadir");
    symlinkSync(path.join(dbm.dataDir, "ttc-dotfile.md"), path.join(primary, "CLAUDE.md"));
    const result = await mirror.mirrorStack(stack, {});
    expect(existsSync(path.join(backup, "CLAUDE.md"))).toBe(false);
    expect(result.warnings.some((w) => w.includes("CLAUDE.md") && w.includes(LOGIN_REASON))).toBe(true);
  });

  // `os.homedir()` ignores a changed $HOME under Bun and the mirror has no home seam, so the real
  // home's folders are linked to (never read: the refusal happens first; nothing is created). Only
  // folders that exist can be exercised, so on a machine with none the test is skipped by name.
  const SECRET_HOME_FOLDERS = [".ssh", ".aws", ".gnupg", ".kube", ".docker", ".git-credentials", ".npmrc", ".netrc"]
    .filter((n) => existsSync(path.join(homedir(), n)));
  test.skipIf(AGETOR_WINDOWS_SKIP || SECRET_HOME_FOLDERS.length === 0)("a link at or inside a secret-bearing home folder (~/.ssh, ~/.git-credentials, ...) is refused as login data, not merely for its extension [SKIPPED when none of these folders exists on this machine]", async () => {
    const home = homedir();
    const present = SECRET_HOME_FOLDERS;
    for (const name of present) {
      const { primary, backup, stack } = await claudePair("ttc-dot-home");
      symlinkSync(path.join(home, name), path.join(primary, "CLAUDE.md"));
      const result = await mirror.mirrorStack(stack, {});
      expect(existsSync(path.join(backup, "CLAUDE.md")), name).toBe(false);
      expect(result.warnings.some((w) => w.includes("CLAUDE.md") && w.includes(LOGIN_REASON)), name).toBe(true);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Codex: AGENTS.md linked into the data dir is refused", async () => {
    const { pRoot, bRoot, stack } = await codexPair("ttc-dot-cx");
    write(path.join(dbm.dataDir, "ttc-agents.md"), "SENTINEL-agents");
    mkdirSync(pRoot, { recursive: true });
    symlinkSync(path.join(dbm.dataDir, "ttc-agents.md"), path.join(pRoot, "AGENTS.md"));
    const result = await mirror.mirrorStack(stack, {});
    expect(existsSync(path.join(bRoot, "AGENTS.md"))).toBe(false);
    expect(result.warnings.some((w) => w.includes("AGENTS.md") && w.includes(LOGIN_REASON))).toBe(true);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("TT-C: provenance, preview and propagation", () => {
  const provs = async () => (await import("./harness-mirror-provenance.ts")).mirrorProvenance;
  const SENTINEL = "SENTINEL-SECRET-VALUE-9f3a";

  test.skipIf(AGETOR_WINDOWS_SKIP)("every write records a provenance row: file, nested file, JSON key, link and TOML key", async () => {
    const { primary, backup, b, stack } = await claudePair("ttc-rows");
    const shared = realpathSync(mkdtempSync(path.join(ROOT, "agetor-ttc-rows-")));
    write(path.join(shared, "linked", "SKILL.md"), "# l");
    write(path.join(primary, "CLAUDE.md"), "rules\n");
    write(path.join(primary, "skills", "s", "SKILL.md"), "# s");
    mkdirSync(path.join(primary, "skills"), { recursive: true });
    symlinkSync(path.join(shared, "linked"), path.join(primary, "skills", "linked"));
    write(path.join(primary, "settings.json"), JSON.stringify({ model: "opus", env: { FOO: "1" } }));
    await mirror.mirrorStack(stack, {});
    const rows = await (await provs()).list(b);
    const has = (scope: string, p: string, key = "") => rows.some((r) => r.scope === scope && r.path === p && r.key === key);
    expect(has("file", "CLAUDE.md")).toBe(true);
    expect(has("file", "skills/s/SKILL.md")).toBe(true);
    expect(has("link", "skills/linked")).toBe(true);
    expect(has("key", "settings.json", "model")).toBe(true);
    expect(has("key", "settings.json", "env.FOO")).toBe(true);
    expect(rows.every((r) => r.preexisted === false)).toBe(true);
    expect(existsSync(backup)).toBe(true);

    const cx = await codexPair("ttc-rows-cx");
    write(path.join(cx.pRoot, "config.toml"), 'model = "gpt-5"\n[mcp_servers.foo]\ncommand = "x"\n');
    await mirror.mirrorStack(cx.stack, {});
    const cxRows = await (await provs()).list(cx.b);
    expect(cxRows.some((r) => r.scope === "key" && r.path === "config.toml" && r.key === "model")).toBe(true);
    expect(cxRows.some((r) => r.scope === "key" && r.path === "config.toml" && r.key === "mcp_servers.foo")).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the preview carries names only: no value, file content or secret appears anywhere in it", async () => {
    const { primary, backup, a, b, stack } = await claudePair("ttc-preview-names");
    write(path.join(primary, "CLAUDE.md"), `${SENTINEL} rules\n`);
    write(path.join(backup, "CLAUDE.md"), "mine\n");
    write(path.join(primary, "skills", "s", "SKILL.md"), `${SENTINEL} skill`);
    write(path.join(primary, "settings.json"), JSON.stringify({
      model: SENTINEL,
      env: { SAFE_VAR: SENTINEL, API_TOKEN: SENTINEL },
      mcpServers: { srv: { command: "run", args: [SENTINEL] } },
    }));
    write(path.join(backup, "settings.json"), JSON.stringify({ model: `${SENTINEL}-old` }));
    write(path.join(primary, ".claude.json"), JSON.stringify({ mcpServers: { j: { command: "c", args: [SENTINEL] } } }));
    const preview = await mirror.previewMirror({ kind: "claude-code", members: [a, b], mirrorMode: "full" }, { stackId: stack.id });
    expect(preview.plans.length).toBeGreaterThan(0);
    const dumped = JSON.stringify(preview);
    expect(dumped).not.toContain(SENTINEL);
    expect(dumped).not.toContain("SENTINEL");
    // ...but it does name what would change.
    expect(preview.plans[0]!.keys.some((k) => k.key === "env.SAFE_VAR")).toBe(true);
    // A preview writes nothing and records nothing.
    expect(readFileSync(path.join(backup, "CLAUDE.md"), "utf8")).toBe("mine\n");
    expect(await (await provs()).list(b)).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the preview equals the real run: same files and keys, then the real run writes exactly those", async () => {
    const { primary, a, b, stack } = await claudePair("ttc-preview-eq");
    write(path.join(primary, "CLAUDE.md"), "p\n");
    write(path.join(primary, "commands", "c.md"), "c");
    write(path.join(primary, "settings.json"), JSON.stringify({ model: "m", env: { K: "v" } }));
    const draft = { kind: "claude-code" as const, members: [a, b], mirrorMode: "full" as const };
    const preview = await mirror.previewMirror(draft, { stackId: stack.id });
    await mirror.mirrorStack(stack, {});
    const again = await mirror.previewMirror(draft, { stackId: stack.id });
    const plan = preview.plans[0]!;
    const rows = await (await provs()).list(b);
    const written = new Set(rows.map((r) => r.path)); // merged files record per-key rows
    for (const f of [...plan.files.add, ...plan.files.update]) expect(written.has(f), f).toBe(true);
    const keyRows = new Set(rows.filter((r) => r.scope === "key").map((r) => `${r.path}:${r.key}`));
    for (const k of plan.keys.filter((x) => x.action !== "remove")) expect(keyRows.has(`${k.file}:${k.key}`), k.key).toBe(true);
    // Once mirrored, nothing is left to do.
    expect(again.plans[0]!.files.add).toEqual([]);
    expect(again.plans[0]!.files.update).toEqual([]);
    expect(again.plans[0]!.keys.filter((k) => k.action !== "remove")).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("overwrites is false for a clean first copy and true exactly when there are backups or removals", async () => {
    const { primary, a, b, stack } = await claudePair("ttc-overwrites");
    write(path.join(primary, "skills", "s", "SKILL.md"), "# s");
    write(path.join(primary, "settings.json"), JSON.stringify({ model: "m" }));
    const draft = { kind: "claude-code" as const, members: [a, b], mirrorMode: "full" as const };
    const clean = await mirror.previewMirror(draft, { stackId: stack.id });
    expect(clean.overwrites).toBe(false);
    expect(clean.plans[0]!.backups).toEqual([]);
    await mirror.mirrorStack(stack, {});
    const idle = await mirror.previewMirror(draft, { stackId: stack.id });
    expect(idle.overwrites).toBe(false);
    // A pure removal (unedited mirrored file gone from the primary) is an overwrite.
    const { rmSync } = await import("node:fs");
    rmSync(path.join(primary, "skills", "s"), { recursive: true });
    const removal = await mirror.previewMirror(draft, { stackId: stack.id });
    expect(removal.plans[0]!.backups).toEqual([]);
    expect(removal.plans[0]!.files.remove).toEqual(["skills/s/SKILL.md"]);
    expect(removal.overwrites).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("deleting a mirrored JSON key on the primary removes the unedited copy and keeps an edited one with a warning", async () => {
    const { primary, backup, b, stack } = await claudePair("ttc-key-delete");
    write(path.join(primary, "settings.json"), JSON.stringify({ model: "m", env: { A: "1", B: "2" } }));
    write(path.join(backup, "settings.json"), JSON.stringify({ env: { OWN: "o" } }));
    await mirror.mirrorStack(stack, {});
    const s = JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"));
    s.env.B = "edited";
    write(path.join(backup, "settings.json"), JSON.stringify(s));
    write(path.join(primary, "settings.json"), JSON.stringify({}));
    const result = await mirror.mirrorStack(stack, {});
    const after = JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"));
    expect(after.model).toBeUndefined();
    expect(after.env.A).toBeUndefined();
    expect(after.env.B).toBe("edited");
    expect(after.env.OWN).toBe("o");
    expect(result.warnings.some((w) => w.includes("env.B") && w.includes("edited"))).toBe(true);
    expect(await (await provs()).get(b, "settings.json", "env.B")).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a planted provenance row for a settings key or a path outside the allowlist cannot remove anything", async () => {
    const { primary, backup, b, stack } = await claudePair("ttc-planted2");
    write(path.join(primary, "CLAUDE.md"), "p\n");
    write(path.join(primary, "skills", "s", "SKILL.md"), "# s");
    // Under an allowlisted folder, but a never-copy shape (a clone's .git): propagation must not delete it.
    write(path.join(backup, "skills", ".git", "config"), "[remote]");
    write(path.join(backup, ".credentials.json"), '{"claudeAiOauth":"SENTINEL-login"}');
    write(path.join(backup, "settings.json"), JSON.stringify({ forceLoginMethod: "console", model: "own" }));
    const crypto = await import("node:crypto");
    const p = await provs();
    await p.upsert({ harnessId: b, stackId: stack.id, scope: "file", path: ".credentials.json", key: "", valueHash: crypto.createHash("sha256").update('{"claudeAiOauth":"SENTINEL-login"}').digest("hex"), srcMtimeMs: null, srcSize: null, preexisted: false, backupRef: null, updatedAt: 1 });
    await p.upsert({ harnessId: b, stackId: stack.id, scope: "file", path: "skills/.git/config", key: "", valueHash: crypto.createHash("sha256").update("[remote]").digest("hex"), srcMtimeMs: null, srcSize: null, preexisted: false, backupRef: null, updatedAt: 1 });
    await p.upsert({ harnessId: b, stackId: stack.id, scope: "file", path: "../outside.md", key: "", valueHash: "x", srcMtimeMs: null, srcSize: null, preexisted: false, backupRef: null, updatedAt: 1 });
    await mirror.mirrorStack(stack, {});
    await mirror.restoreMirror(b);
    expect(existsSync(path.join(backup, ".credentials.json"))).toBe(true);
    expect(readFileSync(path.join(backup, "skills", ".git", "config"), "utf8")).toBe("[remote]");
    expect(JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8")).forceLoginMethod).toBe("console");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("TT-C: backups and Restore", () => {
  const provs = async () => (await import("./harness-mirror-provenance.ts")).mirrorProvenance;
  const backupsOf = (id: string) => path.join(dbm.dataDir, "mirror-backups", id);

  test.skipIf(AGETOR_WINDOWS_SKIP)("the first overwrite backs up the original; a second overwrite never re-backs-up over it", async () => {
    const { primary, backup, b, stack } = await claudePair("ttc-first-backup");
    write(path.join(primary, "CLAUDE.md"), "p1\n");
    write(path.join(backup, "CLAUDE.md"), "the true original\n");
    write(path.join(primary, "settings.json"), JSON.stringify({ model: "p1" }));
    write(path.join(backup, "settings.json"), JSON.stringify({ model: "true-original" }));
    await mirror.mirrorStack(stack, {});
    expect(existsSync(backupsOf(b))).toBe(true);
    write(path.join(primary, "CLAUDE.md"), "p2 changed\n");
    write(path.join(primary, "settings.json"), JSON.stringify({ model: "p2" }));
    const second = await mirror.mirrorStack(stack, {});
    expect(readFileSync(path.join(backup, "CLAUDE.md"), "utf8")).toBe("p2 changed\n");
    write(path.join(primary, "CLAUDE.md"), "p3 changed again\n");
    await mirror.mirrorStack(stack, {});
    expect(second.warnings.some((w) => w.includes("invalid"))).toBe(false);
    await mirror.restoreMirror(b);
    expect(readFileSync(path.join(backup, "CLAUDE.md"), "utf8")).toBe("the true original\n");
    expect(JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8")).model).toBe("true-original");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Restore puts back a TOML key and a JSON key the primary overwrote, and an original the account deleted", async () => {
    const cx = await codexPair("ttc-restore-toml");
    write(path.join(cx.pRoot, "config.toml"), 'model = "primary"\neffort = "hi"\n');
    write(path.join(cx.bRoot, "config.toml"), 'model = "mine"\n');
    await mirror.mirrorStack(cx.stack, {});
    expect(readFileSync(path.join(cx.bRoot, "config.toml"), "utf8")).toContain("primary");
    await mirror.restoreMirror(cx.b);
    const parsed = Bun.TOML.parse(readFileSync(path.join(cx.bRoot, "config.toml"), "utf8")) as Record<string, any>;
    expect(parsed.model).toBe("mine");
    expect(parsed.effort).toBeUndefined();

    const { primary, backup, b, stack } = await claudePair("ttc-restore-deleted-key");
    write(path.join(primary, "settings.json"), JSON.stringify({ model: "primary" }));
    write(path.join(backup, "settings.json"), JSON.stringify({ model: "mine" }));
    await mirror.mirrorStack(stack, {});
    write(path.join(backup, "settings.json"), JSON.stringify({}));
    const result = await mirror.restoreMirror(b);
    expect(JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8")).model).toBe("mine");
    expect(result.restored).toContain("settings.json:model");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Restore keeps the rows and the saved originals of a kept item; a later clean Restore removes both", async () => {
    const { primary, backup, b, stack } = await claudePair("ttc-restore-retry");
    write(path.join(primary, "CLAUDE.md"), "p\n");
    write(path.join(backup, "CLAUDE.md"), "mine\n");
    write(path.join(primary, "skills", "s", "SKILL.md"), "# s");
    await mirror.mirrorStack(stack, {});
    writeFileSync(path.join(backup, "skills", "s", "SKILL.md"), "# edited by the account");
    const first = await mirror.restoreMirror(b);
    expect(first.kept).toContain("skills/s/SKILL.md");
    expect(readFileSync(path.join(backup, "skills", "s", "SKILL.md"), "utf8")).toBe("# edited by the account");
    expect(await (await provs()).get(b, "skills/s/SKILL.md")).not.toBeNull();
    // The account's original CLAUDE.md came back; the retry still has rows, so the store stays.
    expect(readFileSync(path.join(backup, "CLAUDE.md"), "utf8")).toBe("mine\n");
    expect(existsSync(backupsOf(b))).toBe(true);
    // Once the item matches what the mirror wrote again, the retry clears everything.
    writeFileSync(path.join(backup, "skills", "s", "SKILL.md"), "# s");
    const second = await mirror.restoreMirror(b);
    expect(second.kept).toEqual([]);
    expect(await (await provs()).list(b)).toEqual([]);
    expect(existsSync(backupsOf(b))).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a symlinked mirror-backups root is never read, restored from or removed through", async () => {
    const { primary, backup, b, stack } = await claudePair("ttc-root-link");
    write(path.join(primary, "CLAUDE.md"), "p\n");
    write(path.join(backup, "CLAUDE.md"), "mine\n");
    await mirror.mirrorStack(stack, {});
    const root = path.join(dbm.dataDir, "mirror-backups");
    const { renameSync, rmSync } = await import("node:fs");
    const outside = realpathSync(mkdtempSync(path.join(ROOT, "agetor-ttc-root-out-")));
    write(path.join(outside, b, "files", "CLAUDE.md"), "PLANTED");
    renameSync(root, `${root}.real`);
    symlinkSync(outside, root);
    try {
      const result = await mirror.restoreMirror(b);
      expect(readFileSync(path.join(backup, "CLAUDE.md"), "utf8")).toBe("p\n");
      expect(result.restored).not.toContain("CLAUDE.md");
      await mirror.removeMirrorBackups(b);
      expect(readFileSync(path.join(outside, b, "files", "CLAUDE.md"), "utf8")).toBe("PLANTED");
      expect(lstatSync(root).isSymbolicLink()).toBe(true);
    } finally {
      rmSync(root, { force: true });
      renameSync(`${root}.real`, root);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a symlinked parent inside mirror-backups/<id>/key and link stores is never followed", async () => {
    const { primary, backup, b, stack } = await claudePair("ttc-parent-link");
    write(path.join(primary, "settings.json"), JSON.stringify({ model: "primary" }));
    write(path.join(backup, "settings.json"), JSON.stringify({ model: "mine" }));
    await mirror.mirrorStack(stack, {});
    const store = backupsOf(b);
    const { readdirSync: ls, renameSync, rmSync } = await import("node:fs");
    const outside = realpathSync(mkdtempSync(path.join(ROOT, "agetor-ttc-parent-out-")));
    write(path.join(outside, "keep.txt"), "keep");
    // Replace every child directory of the store with a link to the outside folder.
    for (const name of ls(store)) {
      const p = path.join(store, name);
      if (!lstatSync(p).isDirectory()) continue;
      renameSync(p, `${p}.real`);
      symlinkSync(outside, p);
    }
    await mirror.restoreMirror(b);
    // The planted bytes did not become the account's model, and nothing outside was touched.
    expect(JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8")).model).not.toBe("keep");
    expect(readFileSync(path.join(outside, "keep.txt"), "utf8")).toBe("keep");
    expect(readdirSync(outside)).toEqual(["keep.txt"]);
    await mirror.removeMirrorBackups(b);
    expect(readFileSync(path.join(outside, "keep.txt"), "utf8")).toBe("keep");
    rmSync(store, { recursive: true, force: true });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("W2: a primary deletion of a preexisted key puts the backup's own value back, and nothing is left to restore", async () => {
    const { primary, backup, a, b, stack } = await claudePair("ttc-w2-key");
    const model = () => JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8")).model;
    write(path.join(primary, "settings.json"), JSON.stringify({ model: "primary" }));
    write(path.join(backup, "settings.json"), JSON.stringify({ model: "mine" }));
    const first = await mirror.mirrorStack(stack, {});
    expect(model()).toBe("primary");
    expect(first.replaced).toEqual([{ harnessId: b, file: "settings.json", key: "model", original: new Bun.CryptoHasher("sha256").update('"mine"').digest("hex") }]);
    write(path.join(primary, "settings.json"), JSON.stringify({}));
    const plan = (await mirror.previewMirror({ kind: "claude-code", members: [a, b], mirrorMode: "full" })).plans[0]!;
    expect(plan.keys).toEqual([{ file: "settings.json", key: "model", action: "update" }]);
    const second = await mirror.mirrorStack(stack, {});
    expect(model()).toBe("mine");
    expect(second.leftOut).toEqual([]);
    expect(second.fates).toEqual([{ harnessId: b, rel: "settings.json:model", fate: "given-back" }]);
    expect(await (await provs()).get(b, "settings.json", "model")).toBeNull();
    expect(await (await import("./harness-mirror-backup.ts")).readKeyBackups(b, "settings.json")).toEqual({});
    // The account's own from here on: no later run or Restore touches it.
    await mirror.mirrorStack(stack, {});
    expect((await mirror.restoreMirror(b)).warnings).toEqual([]);
    expect(model()).toBe("mine");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("W2: a primary deletion of a preexisted Codex TOML key puts the backup's own back", async () => {
    const cx = await codexPair("ttc-w2-toml");
    const file = path.join(cx.bRoot, "config.toml");
    const doc = () => Bun.TOML.parse(readFileSync(file, "utf8")) as Record<string, any>;
    write(path.join(cx.pRoot, "config.toml"), 'model = "primary"\nother = "x"\n\n[tools]\nweb = true\n');
    write(file, '# my file\n\nmodel = "mine"\n\n[tools]\nweb = false\nown = 1\n');
    await mirror.mirrorStack(cx.stack, {});
    expect(doc()).toEqual({ model: "primary", other: "x", tools: { web: true } });
    write(path.join(cx.pRoot, "config.toml"), 'other = "x"\n');
    await mirror.mirrorStack(cx.stack, {});
    expect(doc()).toEqual({ model: "mine", other: "x", tools: { web: false, own: 1 } });
    const text = readFileSync(file, "utf8");
    expect(text).toStartWith("# my file\n");
    await mirror.mirrorStack(cx.stack, {});
    expect(readFileSync(file, "utf8")).toBe(text);
    expect((await mirror.restoreMirror(cx.b)).warnings).toEqual([]);
    expect(doc()).toEqual({ model: "mine", tools: { web: false, own: 1 } });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a Codex server's stale subtable the merge took out goes back with the server, once the primary has neither", async () => {
    const cx = await codexPair("ttc-w2-subtable");
    const file = path.join(cx.bRoot, "config.toml");
    const own = '[mcp_servers.x]\ncommand = "mine"\n\n[mcp_servers.x.env]\nA = "1"\n';
    write(path.join(cx.pRoot, "config.toml"), 'other = "x"\n\n[mcp_servers.x]\ncommand = "primary"\n');
    write(file, own);
    await mirror.mirrorStack(cx.stack, {});
    await mirror.mirrorStack(cx.stack, {});
    expect((Bun.TOML.parse(readFileSync(file, "utf8")) as Record<string, any>).mcp_servers).toEqual({ x: { command: "primary" } });
    write(path.join(cx.pRoot, "config.toml"), 'other = "x"\n');
    await mirror.mirrorStack(cx.stack, {});
    expect((Bun.TOML.parse(readFileSync(file, "utf8")) as Record<string, any>).mcp_servers).toEqual({ x: { command: "mine", env: { A: "1" } } });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a dropped key the backup changed since stays, and one whose original cannot be read goes", async () => {
    const { primary, backup, b, stack } = await claudePair("ttc-w2-edited");
    write(path.join(primary, "settings.json"), JSON.stringify({ model: "primary", theme: "primary" }));
    write(path.join(backup, "settings.json"), JSON.stringify({ model: "mine", theme: "mine" }));
    await mirror.mirrorStack(stack, {});
    write(path.join(backup, "settings.json"), JSON.stringify({ model: "edited", theme: "primary" }));
    await (await import("./harness-mirror-backup.ts")).removeMirrorBackups(b);
    write(path.join(primary, "settings.json"), JSON.stringify({}));
    const run = await mirror.mirrorStack(stack, {});
    expect(JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"))).toEqual({ model: "edited" });
    expect(run.leftOut).toEqual([{ harnessId: b, rel: "settings.json:model" }]);
    expect(run.fates).toEqual([{ harnessId: b, rel: "settings.json:theme", fate: "unreadable" }]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a run cut short before its records went calls the backup's own value its own", async () => {
    const { primary, backup, b, stack } = await claudePair("ttc-w2-crash");
    write(path.join(primary, "settings.json"), JSON.stringify({ model: "primary" }));
    write(path.join(backup, "settings.json"), JSON.stringify({ model: "mine" }));
    await mirror.mirrorStack(stack, {});
    write(path.join(primary, "settings.json"), JSON.stringify({}));
    // The file was written, its record is still there.
    write(path.join(backup, "settings.json"), JSON.stringify({ model: "mine" }));
    const run = await mirror.mirrorStack(stack, {});
    expect(run.leftOut).toEqual([]);
    expect(run.fates).toBeUndefined();
    expect(await (await provs()).get(b, "settings.json", "model")).toBeNull();
    expect(JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"))).toEqual({ model: "mine" });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("safe mode leaves what an earlier full copy wrote; back in full mode a key the primary has no more goes back to the backup's own", async () => {
    const { primary, backup, stack } = await claudePair("ttc-w2-safe");
    const allow = () => JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8")).permissions;
    write(path.join(primary, "settings.json"), JSON.stringify({ permissions: { allow: ["Read"] } }));
    write(path.join(backup, "settings.json"), JSON.stringify({ permissions: { allow: ["Edit"] } }));
    await mirror.mirrorStack(stack, {});
    write(path.join(primary, "settings.json"), JSON.stringify({}));
    await mirror.mirrorStack({ ...stack, mirrorMode: "safe" }, {});
    expect(allow()).toEqual({ allow: ["Read"] });
    await mirror.mirrorStack(stack, {});
    expect(allow()).toEqual({ allow: ["Edit"] });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a planted symlink in the backup store makes the overwrite refuse to save through it; nothing lands outside", async () => {
    const { primary, backup, b, stack } = await claudePair("ttc-store-write-link");
    write(path.join(primary, "CLAUDE.md"), "primary\n");
    write(path.join(backup, "CLAUDE.md"), "mine\n");
    const outside = realpathSync(mkdtempSync(path.join(ROOT, "agetor-ttc-store-out-")));
    mkdirSync(backupsOf(b), { recursive: true });
    symlinkSync(outside, path.join(backupsOf(b), "files"));
    await mirror.mirrorStack(stack, {});
    expect(readdirSync(outside)).toEqual([]);
    // The account's own file is never overwritten without a saved original.
    expect(readFileSync(path.join(backup, "CLAUDE.md"), "utf8")).toBe("mine\n");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a backup's dotfile-symlinked settings.json is skipped, not replaced, and its target is untouched", async () => {
    const { primary, backup, stack } = await claudePair("ttc-dest-link-json");
    const outside = realpathSync(mkdtempSync(path.join(ROOT, "agetor-ttc-dest-json-")));
    write(path.join(outside, "settings.json"), JSON.stringify({ model: "dotfile" }));
    write(path.join(primary, "settings.json"), JSON.stringify({ model: "primary" }));
    symlinkSync(path.join(outside, "settings.json"), path.join(backup, "settings.json"));
    const result = await mirror.mirrorStack(stack, {});
    expect(lstatSync(path.join(backup, "settings.json")).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(path.join(outside, "settings.json"), "utf8")).model).toBe("dotfile");
    expect(result.warnings.some((w) => w.includes("settings.json"))).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Restore removes an item the mirror added and leaves the account's own files and keys", async () => {
    const { primary, backup, b, stack } = await claudePair("ttc-restore-added");
    write(path.join(primary, "skills", "new", "SKILL.md"), "# n");
    write(path.join(primary, "settings.json"), JSON.stringify({ model: "m" }));
    write(path.join(backup, "skills", "own", "SKILL.md"), "# own");
    write(path.join(backup, "settings.json"), JSON.stringify({ theme: "dark" }));
    await mirror.mirrorStack(stack, {});
    const result = await mirror.restoreMirror(b);
    expect(existsSync(path.join(backup, "skills", "new", "SKILL.md"))).toBe(false);
    expect(readFileSync(path.join(backup, "skills", "own", "SKILL.md"), "utf8")).toBe("# own");
    expect(JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"))).toEqual({ theme: "dark" });
    expect(result.removed).toContain("skills/new/SKILL.md");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("deleteMirrorStateForHarness queued behind a mirror in flight leaves no rows and no backups", async () => {
    const { primary, backup, b, stack } = await claudePair("ttc-delete-queued");
    write(path.join(primary, "CLAUDE.md"), "p\n");
    write(path.join(backup, "CLAUDE.md"), "mine\n");
    write(path.join(primary, "skills", "s", "SKILL.md"), "# s");
    write(path.join(primary, "settings.json"), JSON.stringify({ env: { FOO: "1" }, model: "opus" }));
    write(path.join(backup, "settings.json"), JSON.stringify({ model: "mine" }));
    const hold = mirror.holdMirrorForTests(b, "after-copy");
    const running = mirror.mirrorStack(stack, {});
    await hold.reached;
    const p = await provs();
    expect((await p.list(b)).length).toBeGreaterThan(0);
    // Requested mid-mirror (the account row stays, so only the queue protects
    // it): it must wait for the run, which still has the merge phase to write.
    let deleted = false;
    const deleting = mirror.deleteMirrorStateForHarness(b).then(() => { deleted = true; });
    for (let i = 0; i < 20; i++) await Bun.sleep(0);
    expect(deleted).toBe(false);
    hold.release();
    await running;
    await deleting;
    expect(await p.list(b)).toEqual([]);
    expect(await (await import("./harness-mirror-provenance.ts")).mirrorSources.get(b)).toBeNull();
    expect(existsSync(backupsOf(b))).toBe(false);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a deleted primary merged file propagates key removals", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("settings.json deleted on the primary: unedited mirrored keys go, edited and the backup's own keys stay; preview shows it", async () => {
    const { primary, backup, a, b, stack } = await claudePair("del-settings");
    write(path.join(primary, "settings.json"), JSON.stringify({ model: "opus", env: { FOO: "1", BAR: "2" } }));
    write(path.join(backup, "settings.json"), JSON.stringify({ theme: "dark", env: { MINE: "x" } }));
    await mirror.mirrorStack(stack, {});
    const mirrored = JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"));
    expect(mirrored.env).toEqual({ MINE: "x", FOO: "1", BAR: "2" });
    // The backup edits one mirrored key, then the primary deletes the whole file.
    mirrored.env.BAR = "edited";
    writeFileSync(path.join(backup, "settings.json"), JSON.stringify(mirrored));
    const { rmSync } = await import("node:fs");
    rmSync(path.join(primary, "settings.json"));

    const preview = await mirror.previewMirror({ kind: "claude-code", members: [a, b], mirrorMode: "full" });
    expect(preview.plans[0]!.keys).toContainEqual({ file: "settings.json", key: "env.FOO", action: "remove" });
    expect(preview.plans[0]!.keys).toContainEqual({ file: "settings.json", key: "model", action: "remove" });
    expect(preview.plans[0]!.kept).toContain("settings.json:env.BAR");
    expect(JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8")).env.FOO).toBe("1");

    const result = await mirror.mirrorStack(stack, {});
    const after = JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"));
    expect(after).toEqual({ theme: "dark", env: { MINE: "x", BAR: "edited" } });
    expect(result.warnings.some((w) => w.includes("env.BAR") && w.includes("edited on this account"))).toBe(true);
    // Nothing left to own: a later run is a no-op.
    await mirror.mirrorStack(stack, {});
    expect(JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"))).toEqual(after);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a primary deletion never creates a backup file that does not exist", async () => {
    const { primary, backup, stack } = await claudePair("del-settings-nofile");
    write(path.join(primary, "settings.json"), JSON.stringify({ env: { FOO: "1" } }));
    await mirror.mirrorStack(stack, {});
    const { rmSync } = await import("node:fs");
    rmSync(path.join(primary, "settings.json"));
    rmSync(path.join(backup, "settings.json"));
    await mirror.mirrorStack(stack, {});
    expect(existsSync(path.join(backup, "settings.json"))).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a key the backup edited and the primary dropped is left out by its key, not as the whole settings.json", async () => {
    const { primary, backup, b, stack } = await claudePair("kept-key-leftout");
    write(path.join(primary, "settings.json"), JSON.stringify({ env: { FOO: "1", BAR: "2" } }));
    await mirror.mirrorStack(stack, {});
    const mirrored = JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"));
    mirrored.env.BAR = "edited";
    writeFileSync(path.join(backup, "settings.json"), JSON.stringify(mirrored));
    write(path.join(primary, "settings.json"), JSON.stringify({ env: { FOO: "1" }, permissions: { allow: ["Read"] } }));

    const result = await mirror.mirrorStack(stack, {});
    expect(JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8")).permissions).toEqual({ allow: ["Read"] });
    expect(result.leftOut).toEqual([{ harnessId: b, rel: "settings.json:env.BAR" }]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Codex: a config.toml key the backup edited and the primary dropped is left out by its key", async () => {
    const { pRoot, bRoot, b, stack } = await codexPair("kept-key-leftout-toml");
    write(path.join(pRoot, "config.toml"), ['model = "gpt-5"', 'approval_policy = "never"', ""].join("\n"));
    await mirror.mirrorStack(stack, {});
    const mirrored = readFileSync(path.join(bRoot, "config.toml"), "utf8");
    writeFileSync(path.join(bRoot, "config.toml"), mirrored.replace('approval_policy = "never"', 'approval_policy = "on-request"'));
    write(path.join(pRoot, "config.toml"), ['model = "gpt-5"', ""].join("\n"));

    const result = await mirror.mirrorStack(stack, {});
    expect(readFileSync(path.join(bRoot, "config.toml"), "utf8")).toContain('approval_policy = "on-request"');
    expect(result.leftOut).toEqual([{ harnessId: b, rel: "config.toml:approval_policy" }]);
  });

  test("changedSettingsKeys names the keys the mirror owns whose value changed, by the mirror's names", () => {
    const before = { env: { A: "1", B: "2" }, permissions: { allow: ["Read"] }, model: "opus", skillOverrides: { s: "on" } };
    const after = { env: { A: "1", C: "3" }, permissions: { allow: ["Read", "Edit"] }, model: "opus" };
    expect(mirror.changedSettingsKeys(before, after).sort()).toEqual(["env.B", "env.C", "permissions", "skillOverrides.s"]);
    expect(mirror.changedSettingsKeys(before, structuredClone(before))).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an unreadable or missing primary account is not a deletion: nothing is removed", async () => {
    const { primary, backup, stack } = await claudePair("del-settings-noroot");
    write(path.join(primary, "settings.json"), JSON.stringify({ env: { FOO: "1" } }));
    await mirror.mirrorStack(stack, {});
    const { rmSync } = await import("node:fs");
    rmSync(primary, { recursive: true });
    await mirror.mirrorStack(stack, {}).catch(() => undefined);
    expect(JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8")).env.FOO).toBe("1");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a primary settings.json that is a dangling dotfile link is left alone, not treated as deleted", async () => {
    const { primary, backup, stack } = await claudePair("del-settings-dangling");
    write(path.join(primary, "settings.json"), JSON.stringify({ env: { FOO: "1" } }));
    await mirror.mirrorStack(stack, {});
    const { rmSync } = await import("node:fs");
    rmSync(path.join(primary, "settings.json"));
    symlinkSync(path.join(primary, "no-such-target.json"), path.join(primary, "settings.json"));
    await mirror.mirrorStack(stack, {});
    expect(JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8")).env.FOO).toBe("1");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Codex config.toml deleted on the primary: mirrored keys and tables go, the backup's own keys stay", async () => {
    const { pRoot, bRoot, stack } = await codexPair("del-config");
    write(path.join(pRoot, "config.toml"), ['model = "gpt-5"', "", "[mcp_servers.docs]", 'command = "docs-mcp"', ""].join("\n"));
    write(path.join(bRoot, "config.toml"), ['model_reasoning_effort = "high"', ""].join("\n"));
    await mirror.mirrorStack(stack, {});
    const mirrored = Bun.TOML.parse(readFileSync(path.join(bRoot, "config.toml"), "utf8")) as Record<string, unknown>;
    expect(mirrored.model).toBe("gpt-5");
    expect((mirrored.mcp_servers as Record<string, unknown>).docs).toBeDefined();
    const { rmSync } = await import("node:fs");
    rmSync(path.join(pRoot, "config.toml"));
    await mirror.mirrorStack(stack, {});
    const after = Bun.TOML.parse(readFileSync(path.join(bRoot, "config.toml"), "utf8")) as Record<string, unknown>;
    expect(after.model).toBeUndefined();
    expect((after.mcp_servers as Record<string, unknown> | undefined)?.docs).toBeUndefined();
    expect(after.model_reasoning_effort).toBe("high");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a primary whose folder comes from the core's environment", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a changed CLAUDE_CONFIG_DIR, with the account unchanged, skips the backup entirely; it mirrors again once it resolves back", async () => {
    const dirA = mkdtempSync(path.join(ROOT, "agetor-envroot-a-"));
    const dirB = mkdtempSync(path.join(ROOT, "agetor-envroot-b-"));
    const backup = mkdtempSync(path.join(ROOT, "agetor-envroot-backup-"));
    const primaryId = unique("envroot-p");
    dbm.harnesses.insert({ id: primaryId, kind: "claude-code", label: primaryId, home: null, env: {} } as never);
    const b = alias(unique("envroot-b"), backup);
    const stack = await stacks.harnessStacks.create({ label: "envroot", kind: "claude-code", members: [primaryId, b], mirrorMode: "full" });
    const saved = process.env.CLAUDE_CONFIG_DIR;
    try {
      write(path.join(dirA, "settings.json"), JSON.stringify({ env: { FOO: "1" } }));
      write(path.join(dirA, "skills", "a-skill", "SKILL.md"), "# a");
      process.env.CLAUDE_CONFIG_DIR = dirA;
      await mirror.mirrorStack(stack, {});
      expect(JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8")).env.FOO).toBe("1");
      expect(existsSync(path.join(backup, "skills", "a-skill", "SKILL.md"))).toBe(true);

      // Another core environment: the same account now resolves to dirB,
      // which has neither the key nor the skill.
      write(path.join(dirB, "settings.json"), JSON.stringify({ model: "sonnet" }));
      process.env.CLAUDE_CONFIG_DIR = dirB;
      const before = readFileSync(path.join(backup, "settings.json"), "utf8");
      const preview = await mirror.previewMirror({ kind: "claude-code", members: [primaryId, b], mirrorMode: "full" });
      expect(preview.plans[0]!.files.remove).toEqual([]);
      expect(preview.plans[0]!.keys).toEqual([]);
      expect(preview.plans[0]!.warnings.some((w) => w.startsWith("skipped: the primary account's config folder is now"))).toBe(true);
      const moved = await mirror.mirrorStack(stack, {});
      expect(moved.warnings.some((w) => w.includes("config folder is now") && w.includes("nothing is copied to or removed"))).toBe(true);
      // Nothing from dirB lands in the backup, and nothing is removed.
      expect(readFileSync(path.join(backup, "settings.json"), "utf8")).toBe(before);
      expect(existsSync(path.join(backup, "skills", "a-skill", "SKILL.md"))).toBe(true);
      // Still the unexpected folder on the next run: still nothing removed.
      await mirror.mirrorStack(stack, {});
      expect(existsSync(path.join(backup, "skills", "a-skill", "SKILL.md"))).toBe(true);

      // Back to the recorded folder: deletions propagate again.
      process.env.CLAUDE_CONFIG_DIR = dirA;
      const { rmSync } = await import("node:fs");
      rmSync(path.join(dirA, "skills", "a-skill"), { recursive: true });
      const back = await mirror.mirrorStack(stack, {});
      expect(back.warnings.some((w) => w.includes("config folder is now"))).toBe(false);
      expect(existsSync(path.join(backup, "skills", "a-skill", "SKILL.md"))).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = saved;
      await stacks.harnessStacks.delete(stack.id);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("re-pointing the primary account itself is a real change: deletions propagate from the new folder", async () => {
    const { primary, backup, a, stack } = await claudePair("envroot-explicit");
    write(path.join(primary, "skills", "old-skill", "SKILL.md"), "# old");
    await mirror.mirrorStack(stack, {});
    expect(existsSync(path.join(backup, "skills", "old-skill", "SKILL.md"))).toBe(true);
    const moved = mkdtempSync(path.join(ROOT, "agetor-envroot-explicit-new-"));
    write(path.join(moved, "settings.json"), "{}");
    dbm.harnesses.update(a, { home: moved });
    const result = await mirror.mirrorStack((await stacks.harnessStacks.get(stack.id))!, {});
    expect(result.warnings.some((w) => w.includes("config folder is now"))).toBe(false);
    expect(existsSync(path.join(backup, "skills", "old-skill", "SKILL.md"))).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a recorded folder that no longer exists is stale; a missing folder is never recorded; a full Restore clears the record", async () => {
    const dirA = mkdtempSync(path.join(ROOT, "agetor-envstale-a-"));
    const dirB = mkdtempSync(path.join(ROOT, "agetor-envstale-b-"));
    const missing = path.join(tmpdir(), `agetor-envstale-missing-${randomUUID()}`);
    const backup = mkdtempSync(path.join(ROOT, "agetor-envstale-backup-"));
    const primaryId = unique("envstale-p");
    dbm.harnesses.insert({ id: primaryId, kind: "claude-code", label: primaryId, home: null, env: {} } as never);
    const b = alias(unique("envstale-b"), backup);
    const stack = await stacks.harnessStacks.create({ label: "envstale", kind: "claude-code", members: [primaryId, b], mirrorMode: "full" });
    const { mirrorSources } = await import("./harness-mirror-provenance.ts");
    const { rmSync } = await import("node:fs");
    const saved = process.env.CLAUDE_CONFIG_DIR;
    try {
      // A run against a missing folder records nothing.
      process.env.CLAUDE_CONFIG_DIR = missing;
      await mirror.mirrorStack(stack, {});
      expect(await mirrorSources.get(b)).toBeNull();
      // The first real folder becomes the reference.
      write(path.join(dirA, "skills", "s", "SKILL.md"), "# s");
      process.env.CLAUDE_CONFIG_DIR = dirA;
      await mirror.mirrorStack(stack, {});
      expect((await mirrorSources.get(b))?.primaryRoot.split("\n")[0]).toBe(path.resolve(dirA));
      // The reference folder is gone: it no longer blocks the new one.
      rmSync(dirA, { recursive: true });
      write(path.join(dirB, "skills", "t", "SKILL.md"), "# t");
      process.env.CLAUDE_CONFIG_DIR = dirB;
      const result = await mirror.mirrorStack(stack, {});
      expect(result.warnings.some((w) => w.includes("config folder is now"))).toBe(false);
      expect(existsSync(path.join(backup, "skills", "t", "SKILL.md"))).toBe(true);
      expect((await mirrorSources.get(b))?.primaryRoot.split("\n")[0]).toBe(path.resolve(dirB));
      // A Restore back to the backup's own originals clears the record.
      await mirror.restoreMirror(b);
      expect(await mirrorSources.get(b)).toBeNull();
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = saved;
      await stacks.harnessStacks.delete(stack.id);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("account delete drops the backup's recorded source", async () => {
    const { b, stack } = await claudePair("envroot-delete");
    await mirror.mirrorStack(stack, {});
    const { mirrorSources } = await import("./harness-mirror-provenance.ts");
    expect(await mirrorSources.get(b)).not.toBeNull();
    await stacks.harnessStacks.delete(stack.id);
    dbm.harnesses.delete(b);
    expect(await mirrorSources.get(b)).toBeNull();
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("review fix round: mirror correctness (R-M1, R-M2, S1-S4, S14, N1-N3)", () => {
  const provs = async () => (await import("./harness-mirror-provenance.ts")).mirrorProvenance;
  const sources = async () => (await import("./harness-mirror-provenance.ts")).mirrorSources;

  /** Run `fn` with the process CLAUDE_CONFIG_DIR / CODEX_HOME set as given
   *  (undefined unsets), restoring both afterwards. */
  async function withProcessRoots(fn: (set: (name: "CLAUDE_CONFIG_DIR" | "CODEX_HOME", value: string | undefined) => void) => Promise<void>) {
    const saved = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME };
    const set = (name: "CLAUDE_CONFIG_DIR" | "CODEX_HOME", value: string | undefined) => {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    };
    try {
      await fn(set);
    } finally {
      set("CLAUDE_CONFIG_DIR", saved.CLAUDE_CONFIG_DIR);
      set("CODEX_HOME", saved.CODEX_HOME);
    }
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("R-M1: when every top-level key on the backup is mirror-owned and the primary drops them, they are really removed", async () => {
    const { pRoot, bRoot, a, b, stack } = await codexPair("rm1-all-owned");
    write(path.join(pRoot, "config.toml"), ['model = "gpt-5"', 'approval_policy = "never"', ""].join("\n"));
    await mirror.mirrorStack(stack, {});
    const p = await provs();
    expect((await p.listForPath(b, "config.toml")).filter((r) => r.scope === "key").map((r) => r.key).sort()).toEqual(["approval_policy", "model"]);

    const { rmSync } = await import("node:fs");
    rmSync(path.join(pRoot, "config.toml"));
    const preview = await mirror.previewMirror({ kind: "codex", members: [a, b], mirrorMode: "full" });
    expect(preview.plans[0]!.keys).toContainEqual({ file: "config.toml", key: "model", action: "remove" });
    expect(preview.plans[0]!.keys).toContainEqual({ file: "config.toml", key: "approval_policy", action: "remove" });

    await mirror.mirrorStack(stack, {});
    const after = Bun.TOML.parse(readFileSync(path.join(bRoot, "config.toml"), "utf8")) as Record<string, unknown>;
    expect(after.model).toBeUndefined();
    expect(after.approval_policy).toBeUndefined();
    expect(await p.listForPath(b, "config.toml")).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("R-M1: a primary that drops its last top-level key (keeping a table) removes the mirrored keys and keeps the table", async () => {
    const { pRoot, bRoot, b, stack } = await codexPair("rm1-last-top");
    write(path.join(pRoot, "config.toml"), ['model = "gpt-5"', "", "[mcp_servers.docs]", 'command = "docs-mcp"', ""].join("\n"));
    await mirror.mirrorStack(stack, {});
    write(path.join(pRoot, "config.toml"), ["[mcp_servers.docs]", 'command = "docs-mcp"', ""].join("\n"));
    await mirror.mirrorStack(stack, {});
    const after = Bun.TOML.parse(readFileSync(path.join(bRoot, "config.toml"), "utf8")) as Record<string, unknown>;
    expect(after.model).toBeUndefined();
    expect((after.mcp_servers as Record<string, Record<string, unknown>>).docs!.command).toBe("docs-mcp");
    expect(await (await provs()).get(b, "config.toml", "model")).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("R-M2: a backup whose folder comes from the environment is skipped when it resolves elsewhere; Restore refuses there", async () => {
    const primary = mkdtempSync(path.join(ROOT, "agetor-rm2-p-"));
    const dirX = mkdtempSync(path.join(ROOT, "agetor-rm2-x-"));
    const dirY = mkdtempSync(path.join(ROOT, "agetor-rm2-y-"));
    const a = alias(unique("rm2-a"), primary);
    const b = unique("rm2-b");
    dbm.harnesses.insert({ id: b, kind: "claude-code", label: b, home: null, env: {} } as never);
    const stack = await stacks.harnessStacks.create({ label: "rm2", kind: "claude-code", members: [a, b], mirrorMode: "full" });
    write(path.join(primary, "CLAUDE.md"), "primary\n");
    write(path.join(dirX, "CLAUDE.md"), "mine\n");
    write(path.join(dirY, "CLAUDE.md"), "another folder\n");
    try {
      await withProcessRoots(async (set) => {
        set("CLAUDE_CONFIG_DIR", dirX);
        await mirror.mirrorStack(stack, {});
        expect(readFileSync(path.join(dirX, "CLAUDE.md"), "utf8")).toBe("primary\n");
        expect((await (await sources()).get(b))?.backupRoot.split("\n")[0]).toBe(path.resolve(dirX));

        // Another core environment: the same account now resolves to dirY.
        set("CLAUDE_CONFIG_DIR", dirY);
        const preview = await mirror.previewMirror({ kind: "claude-code", members: [a, b], mirrorMode: "full" });
        expect(preview.plans[0]!.files).toEqual({ add: [], update: [], remove: [] });
        expect(preview.plans[0]!.backups).toEqual([]);
        expect(preview.plans[0]!.warnings.some((w) => w.startsWith("skipped: this account's config folder is now"))).toBe(true);
        const moved = await mirror.mirrorStack(stack, {});
        expect(moved.warnings.some((w) => w.includes("this account's config folder is now") && w.includes(dirX))).toBe(true);
        // dirY is untouched, and the original saved from dirX is not replaced by dirY's file.
        expect(readFileSync(path.join(dirY, "CLAUDE.md"), "utf8")).toBe("another folder\n");
        const refused = await mirror.restoreMirror(b);
        expect(refused.warnings.some((w) => w.startsWith("restore refused: this account's config folder is now"))).toBe(true);
        expect(refused.restored).toEqual([]);
        expect(readFileSync(path.join(dirY, "CLAUDE.md"), "utf8")).toBe("another folder\n");
        expect((await (await provs()).list(b)).length).toBeGreaterThan(0);

        // Back to the recorded folder: Restore puts the real original back there.
        set("CLAUDE_CONFIG_DIR", dirX);
        const restored = await mirror.restoreMirror(b);
        expect(restored.restored).toContain("CLAUDE.md");
        expect(readFileSync(path.join(dirX, "CLAUDE.md"), "utf8")).toBe("mine\n");
      });
    } finally {
      await stacks.harnessStacks.delete(stack.id);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("R-M2: a recorded backup folder that no longer exists is stale; re-pointing the backup is a real change", async () => {
    const primary = mkdtempSync(path.join(ROOT, "agetor-rm2s-p-"));
    const dirX = mkdtempSync(path.join(ROOT, "agetor-rm2s-x-"));
    const dirY = mkdtempSync(path.join(ROOT, "agetor-rm2s-y-"));
    const a = alias(unique("rm2s-a"), primary);
    const b = unique("rm2s-b");
    dbm.harnesses.insert({ id: b, kind: "claude-code", label: b, home: null, env: {} } as never);
    const stack = await stacks.harnessStacks.create({ label: "rm2s", kind: "claude-code", members: [a, b], mirrorMode: "full" });
    write(path.join(primary, "skills", "s", "SKILL.md"), "# s");
    const { rmSync } = await import("node:fs");
    try {
      await withProcessRoots(async (set) => {
        set("CLAUDE_CONFIG_DIR", dirX);
        await mirror.mirrorStack(stack, {});
        rmSync(dirX, { recursive: true });
        set("CLAUDE_CONFIG_DIR", dirY);
        const result = await mirror.mirrorStack(stack, {});
        expect(result.warnings.some((w) => w.includes("config folder is now"))).toBe(false);
        expect(existsSync(path.join(dirY, "skills", "s", "SKILL.md"))).toBe(true);
        expect((await (await sources()).get(b))?.backupRoot.split("\n")[0]).toBe(path.resolve(dirY));
        // The user gives the account its own folder: a changed fingerprint is never skipped.
        const own = mkdtempSync(path.join(ROOT, "agetor-rm2s-own-"));
        dbm.harnesses.update(b, { home: own });
        const repointed = await mirror.mirrorStack((await stacks.harnessStacks.get(stack.id))!, {});
        expect(repointed.warnings.some((w) => w.includes("config folder is now"))).toBe(false);
        expect(existsSync(path.join(own, "skills", "s", "SKILL.md"))).toBe(true);
      });
    } finally {
      await stacks.harnessStacks.delete(stack.id);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("R-M2: a Claude backup whose old config root is gone but whose old .claude.json folder still exists is skipped, its originals kept", async () => {
    const primary = mkdtempSync(path.join(ROOT, "agetor-rm2j-p-"));
    const home = mkdtempSync(path.join(ROOT, "agetor-rm2j-home-"));
    const elsewhere = mkdtempSync(path.join(ROOT, "agetor-rm2j-z-"));
    const a = alias(unique("rm2j-a"), primary);
    const b = unique("rm2j-b");
    // No folder of its own: config root <HOME>/.claude, `.claude.json` in <HOME>,
    // unless the core has a CLAUDE_CONFIG_DIR.
    dbm.harnesses.insert({ id: b, kind: "claude-code", label: b, home: null, env: { HOME: home } } as never);
    const stack = await stacks.harnessStacks.create({ label: "rm2j", kind: "claude-code", members: [a, b], mirrorMode: "full" });
    write(path.join(primary, ".claude.json"), JSON.stringify({ mcpServers: { docs: { command: "primary" } } }));
    write(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { docs: { command: "mine" } } }));
    write(path.join(home, ".claude", "CLAUDE.md"), "x\n");
    const { rmSync } = await import("node:fs");
    try {
      await withProcessRoots(async (set) => {
        set("CLAUDE_CONFIG_DIR", undefined);
        await mirror.mirrorStack(stack, {});
        const p = await provs();
        expect((await p.get(b, ".claude.json", "mcpServers.docs"))?.backupRef).toBeTruthy();
        rmSync(path.join(home, ".claude"), { recursive: true });
        set("CLAUDE_CONFIG_DIR", elsewhere);
        const result = await mirror.mirrorStack(stack, {});
        expect(result.warnings.some((w) => w.includes("skipped: this account's .claude.json folder is now"))).toBe(true);
        expect(result.warnings.some((w) => w.includes("are dropped"))).toBe(false);
        expect((await p.get(b, ".claude.json", "mcpServers.docs"))?.backupRef).toBeTruthy();
        // Back where it was, the original still comes back.
        set("CLAUDE_CONFIG_DIR", undefined);
        mkdirSync(path.join(home, ".claude"));
        const restored = await mirror.restoreMirror(b);
        expect(restored.restored).toContain(".claude.json:mcpServers.docs");
        expect(JSON.parse(readFileSync(path.join(home, ".claude.json"), "utf8")).mcpServers.docs.command).toBe("mine");
      });
    } finally {
      await stacks.harnessStacks.delete(stack.id);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("R-M2: a planted mirror-sources row naming a folder inside a protected folder only causes a skip, never a stat or a write", async () => {
    const home = realpathSync(mkdtempSync(path.join(ROOT, "agetor-rm2-tcc-home-")));
    const documents = path.join(home, "Documents");
    mkdirSync(documents);
    transfer.setTccHomeForTests(home);
    try {
      const { primary, backup, b, stack } = await claudePair("rm2-planted");
      write(path.join(primary, "CLAUDE.md"), "primary\n");
      await mirror.mirrorStack(stack, {});
      const src = await sources();
      const row = (await src.get(b))!;
      // The planted folder does not exist: a stat would call it stale and the
      // run would go ahead. Locked, any stat below Documents fails anyway.
      await src.set({ ...row, backupRoot: `${path.join(documents, "planted")}\n${path.join(documents, "planted")}` });
      chmodSync(documents, 0o000);
      write(path.join(primary, "CLAUDE.md"), "primary v2\n");
      const result = await mirror.mirrorStack(stack, {});
      chmodSync(documents, 0o700);
      expect(result.warnings.some((w) => w.includes("skipped: this account's config folder is now"))).toBe(true);
      expect(readFileSync(path.join(backup, "CLAUDE.md"), "utf8")).toBe("primary\n");
      expect(existsSync(path.join(documents, "planted"))).toBe(false);
    } finally {
      chmodSync(documents, 0o700);
      transfer.setTccHomeForTests(null);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("R-M2: a backup re-pointed to another folder has its old records dropped: they never remove, back up or restore anything there", async () => {
    const { primary, backup, a, b, stack } = await claudePair("rm2-repoint");
    write(path.join(primary, "skills", "s", "SKILL.md"), "# shared skill");
    write(path.join(primary, "CLAUDE.md"), "primary\n");
    write(path.join(backup, "CLAUDE.md"), "mine\n");
    await mirror.mirrorStack(stack, {});
    const p = await provs();
    expect(await p.get(b, "skills/s/SKILL.md")).not.toBeNull();
    // The user re-points the backup at a folder that has its own copy of the
    // same skill (identical bytes), and the primary then drops the skill.
    const moved = mkdtempSync(path.join(ROOT, "agetor-rm2-repoint-new-"));
    write(path.join(moved, "skills", "s", "SKILL.md"), "# shared skill");
    write(path.join(moved, "CLAUDE.md"), "new folder's own\n");
    dbm.harnesses.update(b, { home: moved });
    const { rmSync } = await import("node:fs");
    rmSync(path.join(primary, "skills", "s"), { recursive: true });

    const preview = await mirror.previewMirror({ kind: "claude-code", members: [a, b], mirrorMode: "full" });
    const notice = `this account's config folder changed from ${path.resolve(backup)} to ${path.resolve(moved)}`;
    expect(preview.plans[0]!.warnings.some((w) => w.startsWith(notice))).toBe(true);
    expect(preview.plans[0]!.files.remove).toEqual([]);
    expect(preview.plans[0]!.kept).toEqual([]);

    const result = await mirror.mirrorStack((await stacks.harnessStacks.get(stack.id))!, {});
    expect(result.warnings.some((w) => w.includes(notice) && w.includes("are dropped"))).toBe(true);
    // The new folder's own skill is not removed on the strength of a record
    // written in the old folder.
    expect(readFileSync(path.join(moved, "skills", "s", "SKILL.md"), "utf8")).toBe("# shared skill");
    expect(await p.get(b, "skills/s/SKILL.md")).toBeNull();
    expect((await (await sources()).get(b))?.backupRoot.split("\n")[0]).toBe(path.resolve(moved));
    // Restore now puts back the new folder's own original, never the old one's.
    const restored = await mirror.restoreMirror(b);
    expect(restored.restored).toContain("CLAUDE.md");
    expect(readFileSync(path.join(moved, "CLAUDE.md"), "utf8")).toBe("new folder's own\n");
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("R-M2/S3: Restore drops records for a folder that is gone, says so, and never writes their originals here", async () => {
    const primary = mkdtempSync(path.join(ROOT, "agetor-rm2g-p-"));
    const dirX = mkdtempSync(path.join(ROOT, "agetor-rm2g-x-"));
    const dirY = mkdtempSync(path.join(ROOT, "agetor-rm2g-y-"));
    const a = alias(unique("rm2g-a"), primary);
    const b = unique("rm2g-b");
    dbm.harnesses.insert({ id: b, kind: "claude-code", label: b, home: null, env: {} } as never);
    const stack = await stacks.harnessStacks.create({ label: "rm2g", kind: "claude-code", members: [a, b], mirrorMode: "full" });
    write(path.join(primary, "CLAUDE.md"), "primary\n");
    write(path.join(dirX, "CLAUDE.md"), "mine\n");
    write(path.join(dirY, "CLAUDE.md"), "dirY's own\n");
    const { rmSync } = await import("node:fs");
    try {
      await withProcessRoots(async (set) => {
        set("CLAUDE_CONFIG_DIR", dirX);
        await mirror.mirrorStack(stack, {});
        rmSync(dirX, { recursive: true });
        set("CLAUDE_CONFIG_DIR", dirY);
        const dropped = await mirror.restoreMirror(b);
        expect(dropped.warnings.some((w) => w.startsWith(`the mirror's record is for ${path.resolve(dirX)}, which no longer exists`) && w.includes("were dropped"))).toBe(true);
        expect(dropped.restored).toEqual([]);
        expect(readFileSync(path.join(dirY, "CLAUDE.md"), "utf8")).toBe("dirY's own\n");
        expect(await (await provs()).list(b)).toEqual([]);
        expect(await (await sources()).get(b)).toBeNull();
        await mirror.mirrorStack(stack, {});
        // Mirrored as new: dirY's own file is the original now.
        const restored = await mirror.restoreMirror(b);
        expect(restored.warnings.some((w) => w.startsWith("restore refused"))).toBe(false);
        expect(readFileSync(path.join(dirY, "CLAUDE.md"), "utf8")).toBe("dirY's own\n");
      });
    } finally {
      await stacks.harnessStacks.delete(stack.id);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("S1: an unchanged merge never rewrites .claude.json or settings.json, and the preview lists no update", async () => {
    const { primary, backup, a, b, stack } = await claudePair("s1-noop");
    const servers = { docs: { command: "docs-mcp", args: ["--x"] } };
    write(path.join(primary, ".claude.json"), JSON.stringify({ mcpServers: servers, userID: "p" }, null, 2));
    // A layout no serializer reproduces (nested values on one line, no
    // trailing newline): only "nothing changed, nothing written" keeps it.
    const claudeJson = `{\n  "numStartups": 3,\n  "mcpServers": ${JSON.stringify(servers)}\n}`;
    write(path.join(backup, ".claude.json"), claudeJson);
    write(path.join(primary, "settings.json"), JSON.stringify({ model: "opus" }));
    const settings = '{ "theme": "dark", "model": "opus" }\n';
    write(path.join(backup, "settings.json"), settings);
    const old = new Date(Date.now() - 60_000);
    utimesSync(path.join(backup, ".claude.json"), old, old);
    const before = statSync(path.join(backup, ".claude.json")).mtimeMs;

    const preview = await mirror.previewMirror({ kind: "claude-code", members: [a, b], mirrorMode: "full" });
    expect(preview.plans[0]!.files.update).not.toContain(".claude.json");
    expect(preview.plans[0]!.files.update).not.toContain("settings.json");
    const result = await mirror.mirrorStack(stack, {});
    expect(rels(result)).not.toContain(".claude.json");
    expect(readFileSync(path.join(backup, ".claude.json"), "utf8")).toBe(claudeJson);
    expect(statSync(path.join(backup, ".claude.json")).mtimeMs).toBe(before);
    expect(readFileSync(path.join(backup, "settings.json"), "utf8")).toBe(settings);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("S1: a needed write keeps the file's own indentation and trailing-newline style", async () => {
    const { primary, backup, stack } = await claudePair("s1-style");
    write(path.join(primary, ".claude.json"), JSON.stringify({ mcpServers: { docs: { command: "d" } } }));
    write(path.join(backup, ".claude.json"), JSON.stringify({ numStartups: 3 }, null, 2));
    write(path.join(primary, "settings.json"), JSON.stringify({ model: "opus" }));
    write(path.join(backup, "settings.json"), '{\n\t"theme": "dark"\n}\n');
    await mirror.mirrorStack(stack, {});
    const claudeJson = readFileSync(path.join(backup, ".claude.json"), "utf8");
    expect(claudeJson).toBe(JSON.stringify({ numStartups: 3, mcpServers: { docs: { command: "d" } } }, null, 2));
    const settings = readFileSync(path.join(backup, "settings.json"), "utf8");
    expect(settings).toBe('{\n\t"theme": "dark",\n\t"model": "opus"\n}\n');
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("S2: one file that cannot be copied is a skip: the rest of the entry mirrors and deletions still propagate", async () => {
    const { primary, backup, stack } = await claudePair("s2-one-file");
    write(path.join(primary, "skills", "a-locked", "SKILL.md"), "# locked");
    write(path.join(primary, "skills", "b-fine", "SKILL.md"), "# fine");
    write(path.join(primary, "skills", "c-gone", "SKILL.md"), "# gone");
    await mirror.mirrorStack(stack, {});
    expect(existsSync(path.join(backup, "skills", "c-gone", "SKILL.md"))).toBe(true);
    const { rmSync } = await import("node:fs");
    rmSync(path.join(backup, "skills", "a-locked"), { recursive: true });
    rmSync(path.join(primary, "skills", "c-gone"), { recursive: true });
    write(path.join(primary, "skills", "b-fine", "SKILL.md"), "# fine v2");
    chmodSync(path.join(primary, "skills", "a-locked", "SKILL.md"), 0o000);
    try {
      const result = await mirror.mirrorStack(stack, {});
      expect(result.warnings.some((w) => w.includes("skills/a-locked/SKILL.md: could not be copied"))).toBe(true);
      expect(readFileSync(path.join(backup, "skills", "b-fine", "SKILL.md"), "utf8")).toBe("# fine v2");
      expect(existsSync(path.join(backup, "skills", "c-gone", "SKILL.md"))).toBe(false);
      expect(existsSync(path.join(backup, "skills", "a-locked", "SKILL.md"))).toBe(false);
    } finally {
      chmodSync(path.join(primary, "skills", "a-locked", "SKILL.md"), 0o600);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("S2: a file over the generic 64 MB cap copies under its payload budget; a single file over its cap is a skip in the preview and the run", async () => {
    const { primary, backup, a, b, stack } = await claudePair("s2-cap");
    const { truncateSync, rmSync } = await import("node:fs");
    const big = 65 * 1024 * 1024;
    const asset = path.join(primary, "plugins", "cache", "mk", "plug", "1.0.0", "asset.bin");
    write(asset, "");
    truncateSync(asset, big);
    write(path.join(primary, "plugins", "installed_plugins.json"), JSON.stringify({
      version: 2,
      plugins: { "plug@mk": [{ scope: "user", installPath: path.join(primary, "plugins", "cache", "mk", "plug", "1.0.0") }] },
    }));
    write(path.join(primary, "CLAUDE.md"), "");
    truncateSync(path.join(primary, "CLAUDE.md"), big);
    try {
      const preview = await mirror.previewMirror({ kind: "claude-code", members: [a, b], mirrorMode: "full" });
      expect(preview.plans[0]!.files.add).not.toContain("CLAUDE.md");
      expect(preview.plans[0]!.warnings.some((w) => w.startsWith("CLAUDE.md: larger than the 64 MB mirror limit"))).toBe(true);
      const result = await mirror.mirrorStack(stack, {});
      expect(result.warnings.some((w) => w.includes(": CLAUDE.md: larger than the 64 MB mirror limit"))).toBe(true);
      expect(existsSync(path.join(backup, "CLAUDE.md"))).toBe(false);
      expect(statSync(path.join(backup, "plugins", "cache", "mk", "plug", "1.0.0", "asset.bin")).size).toBe(big);
      const registry = JSON.parse(readFileSync(path.join(backup, "plugins", "installed_plugins.json"), "utf8"));
      expect(registry.plugins["plug@mk"][0].installPath).toBe(path.join(backup, "plugins", "cache", "mk", "plug", "1.0.0"));
    } finally {
      rmSync(primary, { recursive: true, force: true });
      rmSync(backup, { recursive: true, force: true });
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("S3: a marketplace the primary removes from extraKnownMarketplaces leaves the backups; the backup's own and edited ones stay", async () => {
    const { primary, backup, stack } = await claudePair("s3-markets");
    const market = (repo: string) => ({ source: { source: "github", repo } });
    write(path.join(primary, "settings.json"), JSON.stringify({ extraKnownMarketplaces: { one: market("o/one"), two: market("o/two"), three: market("o/three") } }));
    write(path.join(backup, "settings.json"), JSON.stringify({ extraKnownMarketplaces: { own: market("me/own") } }));
    await mirror.mirrorStack(stack, {});
    const mirrored = JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"));
    expect(Object.keys(mirrored.extraKnownMarketplaces).sort()).toEqual(["one", "own", "three", "two"]);
    mirrored.extraKnownMarketplaces.three = market("me/edited");
    writeFileSync(path.join(backup, "settings.json"), JSON.stringify(mirrored));
    write(path.join(primary, "settings.json"), JSON.stringify({ extraKnownMarketplaces: { one: market("o/one") } }));
    const result = await mirror.mirrorStack(stack, {});
    const after = JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"));
    expect(after.extraKnownMarketplaces).toEqual({ one: market("o/one"), own: market("me/own"), three: market("me/edited") });
    expect(result.warnings.some((w) => w.includes("extraKnownMarketplaces.three") && w.includes("edited on this account"))).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("S4: an added file is recorded before it is copied, so a crash before the final record leaves it owned", async () => {
    const { primary, backup, b, stack } = await claudePair("s4-intent");
    write(path.join(primary, "skills", "s", "SKILL.md"), "# s");
    const p = await provs();
    const hold = mirror.holdMirrorForTests(b, "file-copied");
    const running = mirror.mirrorStack(stack, {});
    await hold.reached;
    // The file is in place; this is where a crash would stop the run.
    expect(readFileSync(path.join(backup, "skills", "s", "SKILL.md"), "utf8")).toBe("# s");
    const intent = await p.get(b, "skills/s/SKILL.md");
    expect(intent).not.toBeNull();
    expect(intent!.srcMtimeMs).toBeNull();
    hold.release();
    await running;
    // Put the database back to the crash state and run again: the equal-stamp
    // file is adopted, so a later primary deletion removes it.
    await p.upsert(intent!);
    await mirror.mirrorStack(stack, {});
    expect((await p.get(b, "skills/s/SKILL.md"))!.srcMtimeMs).not.toBeNull();
    const { rmSync } = await import("node:fs");
    rmSync(path.join(primary, "skills", "s"), { recursive: true });
    await mirror.mirrorStack(stack, {});
    expect(existsSync(path.join(backup, "skills", "s", "SKILL.md"))).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("S14: a primary merged file back within the recheck window is not a deletion", async () => {
    const { primary, backup, b, stack } = await claudePair("s14-recheck");
    write(path.join(primary, "settings.json"), JSON.stringify({ env: { FOO: "1" } }));
    await mirror.mirrorStack(stack, {});
    const { rmSync } = await import("node:fs");
    rmSync(path.join(primary, "settings.json"));
    const hold = mirror.holdMirrorForTests(b, "primary-deletion-recheck");
    const running = mirror.mirrorStack(stack, {});
    await hold.reached;
    // An editor saving by rename puts the file back a moment later.
    write(path.join(primary, "settings.json"), JSON.stringify({ env: { FOO: "1" } }));
    hold.release();
    await running;
    expect(JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8")).env.FOO).toBe("1");
    expect(await (await provs()).get(b, "settings.json", "env.FOO")).not.toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("S14: a primary whose CODEX_HOME comes from the environment is skipped when it resolves elsewhere", async () => {
    const dirA = mkdtempSync(path.join(ROOT, "agetor-s14-cx-a-"));
    const dirB = mkdtempSync(path.join(ROOT, "agetor-s14-cx-b-"));
    const backupHome = mkdtempSync(path.join(ROOT, "agetor-s14-cx-backup-"));
    const primaryId = unique("s14-cx-p");
    dbm.harnesses.insert({ id: primaryId, kind: "codex", label: primaryId, home: null, env: {} } as never);
    const b = codexAlias(unique("s14-cx-b"), backupHome);
    const bRoot = path.join(backupHome, ".codex");
    const stack = await stacks.harnessStacks.create({ label: "s14-cx", kind: "codex", members: [primaryId, b], mirrorMode: "full" });
    try {
      await withProcessRoots(async (set) => {
        write(path.join(dirA, "config.toml"), ['model = "gpt-5"', ""].join("\n"));
        write(path.join(dirA, "skills", "x", "SKILL.md"), "# x");
        set("CODEX_HOME", dirA);
        await mirror.mirrorStack(stack, {});
        expect(existsSync(path.join(bRoot, "skills", "x", "SKILL.md"))).toBe(true);
        set("CODEX_HOME", dirB);
        const result = await mirror.mirrorStack(stack, {});
        expect(result.warnings.some((w) => w.includes("the primary account's config folder is now") && w.includes("CODEX_HOME"))).toBe(true);
        expect(existsSync(path.join(bRoot, "skills", "x", "SKILL.md"))).toBe(true);
        expect((Bun.TOML.parse(readFileSync(path.join(bRoot, "config.toml"), "utf8")) as Record<string, unknown>).model).toBe("gpt-5");
      });
    } finally {
      await stacks.harnessStacks.delete(stack.id);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("S14: a primary whose .claude.json folder alone moves (HOME-only) is skipped; its keys are not removed", async () => {
    const home = mkdtempSync(path.join(ROOT, "agetor-s14-home-"));
    const backup = mkdtempSync(path.join(ROOT, "agetor-s14-home-backup-"));
    const primaryId = unique("s14-home-p");
    // No folder of its own, an env-map HOME: the config root is <HOME>/.claude
    // either way, but `.claude.json` sits in <HOME> unless the core has a
    // CLAUDE_CONFIG_DIR, which then holds it.
    dbm.harnesses.insert({ id: primaryId, kind: "claude-code", label: primaryId, home: null, env: { HOME: home } } as never);
    const b = alias(unique("s14-home-b"), backup);
    const stack = await stacks.harnessStacks.create({ label: "s14-home", kind: "claude-code", members: [primaryId, b], mirrorMode: "full" });
    write(path.join(home, ".claude", "CLAUDE.md"), "rules\n");
    write(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { docs: { command: "d" } } }));
    try {
      await withProcessRoots(async (set) => {
        set("CLAUDE_CONFIG_DIR", undefined);
        await mirror.mirrorStack(stack, {});
        expect(JSON.parse(readFileSync(path.join(backup, ".claude.json"), "utf8")).mcpServers.docs).toBeDefined();
        set("CLAUDE_CONFIG_DIR", path.join(home, ".claude"));
        const result = await mirror.mirrorStack(stack, {});
        expect(result.warnings.some((w) => w.includes("the primary account's .claude.json folder is now"))).toBe(true);
        expect(JSON.parse(readFileSync(path.join(backup, ".claude.json"), "utf8")).mcpServers.docs).toBeDefined();
      });
    } finally {
      await stacks.harnessStacks.delete(stack.id);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("N1: Restore sets an original's mode before the rename, so a link swapped in afterwards is never chmod-ed through", async () => {
    const { primary, backup, b, stack } = await claudePair("n1-chmod");
    const outside = mkdtempSync(path.join(ROOT, "agetor-n1-outside-"));
    const victim = path.join(outside, "victim.txt");
    writeFileSync(victim, "outside\n");
    chmodSync(victim, 0o600);
    write(path.join(primary, "commands", "run.sh"), "new");
    const target = path.join(backup, "commands", "run.sh");
    write(target, "#!/bin/sh\n");
    chmodSync(target, 0o755);
    await mirror.mirrorStack(stack, {});
    // Hold restore right after the renamed original is in place, then swap
    // the file for a link deterministically (the polling race this used to
    // rely on could miss the window entirely on fast machines).
    const hold = mirror.holdMirrorForTests(b, "restore-file-written");
    const restoring = mirror.restoreMirror(b);
    await hold.reached;
    const tmpLink = path.join(outside, "link");
    symlinkSync(victim, tmpLink);
    renameSync(tmpLink, target);
    hold.release();
    const result = await restoring;
    expect(result.restored).toContain("commands/run.sh");
    expect(readlinkSync(target)).toBe(victim);
    expect(statSync(victim).mode & 0o777).toBe(0o600);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("N2: re-adding a file or link the backup deleted keeps its saved original, and Restore puts it back", async () => {
    const { primary, backup, b, stack } = await claudePair("n2-readd");
    write(path.join(primary, "CLAUDE.md"), "primary\n");
    write(path.join(backup, "CLAUDE.md"), "mine\n");
    const ownTarget = realpathSync(mkdtempSync(path.join(ROOT, "agetor-n2-own-")));
    const primaryTarget = realpathSync(mkdtempSync(path.join(ROOT, "agetor-n2-primary-")));
    mkdirSync(path.join(primary, "skills"), { recursive: true });
    mkdirSync(path.join(backup, "skills"), { recursive: true });
    symlinkSync(primaryTarget, path.join(primary, "skills", "linked"));
    symlinkSync(ownTarget, path.join(backup, "skills", "linked"));
    await mirror.mirrorStack(stack, {});
    expect(readFileSync(path.join(backup, "CLAUDE.md"), "utf8")).toBe("primary\n");
    expect(readlinkSync(path.join(backup, "skills", "linked"))).toBe(primaryTarget);
    const { unlinkSync } = await import("node:fs");
    unlinkSync(path.join(backup, "CLAUDE.md"));
    unlinkSync(path.join(backup, "skills", "linked"));
    await mirror.mirrorStack(stack, {});
    expect(readFileSync(path.join(backup, "CLAUDE.md"), "utf8")).toBe("primary\n");
    expect(readlinkSync(path.join(backup, "skills", "linked"))).toBe(primaryTarget);
    const result = await mirror.restoreMirror(b);
    expect(result.restored).toEqual(expect.arrayContaining(["CLAUDE.md", "skills/linked"]));
    expect(readFileSync(path.join(backup, "CLAUDE.md"), "utf8")).toBe("mine\n");
    expect(readlinkSync(path.join(backup, "skills", "linked"))).toBe(ownTarget);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("N3: a mirror sweeps stale .agetor-tmp-* leftovers from the folders it visits, and only those", async () => {
    const { primary, backup, stack } = await claudePair("n3-sweep");
    write(path.join(primary, "skills", "s", "SKILL.md"), "# s");
    await mirror.mirrorStack(stack, {});
    const dir = path.join(backup, "skills", "s");
    const staleFile = path.join(dir, `.agetor-tmp-${randomUUID()}`);
    const staleLink = path.join(dir, `.agetor-tmp-${randomUUID()}`);
    const staleDir = path.join(dir, `.agetor-tmp-${randomUUID()}`);
    const lookalike = path.join(dir, ".agetor-tmp-notours");
    const outside = path.join(mkdtempSync(path.join(ROOT, "agetor-n3-outside-")), "keep.txt");
    writeFileSync(staleFile, "half a copy");
    writeFileSync(outside, "keep");
    symlinkSync(outside, staleLink);
    mkdirSync(staleDir);
    writeFileSync(lookalike, "x");
    transfer.setStaleTempAgeForTests(0);
    try {
      await mirror.mirrorStack(stack, {});
    } finally {
      transfer.setStaleTempAgeForTests(null);
    }
    expect(existsSync(staleFile)).toBe(false);
    expect(lstatSync(dir).isDirectory()).toBe(true);
    expect(existsSync(staleLink)).toBe(false);
    expect(readFileSync(outside, "utf8")).toBe("keep");
    expect(lstatSync(staleDir).isDirectory()).toBe(true);
    expect(existsSync(lookalike)).toBe(true);
    expect(readFileSync(path.join(dir, "SKILL.md"), "utf8")).toBe("# s");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("review rounds 3 and 4: mirror folders, crash windows and Restore (M1, S1-S3, S7, S8, N7-N9; B1-B5)", () => {
  const provenance = async () => (await import("./harness-mirror-provenance.ts")).mirrorProvenance;
  const sources = async () => (await import("./harness-mirror-provenance.ts")).mirrorSources;
  // Everything these tests create is removed afterwards: folders, stacks and
  // each account's saved originals in the data directory.
  const dirs: string[] = [];
  const accounts: string[] = [];
  const stackIds: string[] = [];
  afterAll(async () => {
    const { rmSync } = await import("node:fs");
    for (const id of stackIds) {
      try {
        await stacks.harnessStacks.delete(id);
      } catch {
        // Already gone.
      }
    }
    for (const id of accounts) await mirror.deleteMirrorStateForHarness(id);
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
  const tmp = (slug: string) => {
    const dir = mkdtempSync(path.join(ROOT, `agetor-r2-${slug}-`));
    dirs.push(dir);
    return dir;
  };
  const track = (...ids: string[]) => {
    accounts.push(...ids);
  };
  async function claudeStack(slug: string, primaryId: string, backupId: string) {
    const stack = await stacks.harnessStacks.create({ label: slug, kind: "claude-code", members: [primaryId, backupId], mirrorMode: "full" });
    stackIds.push(stack.id);
    return stack;
  }
  async function pairR2(slug: string) {
    const primary = tmp(`${slug}-p`);
    const backup = tmp(`${slug}-b`);
    const a = alias(unique(`${slug}-a`), primary);
    const b = alias(unique(`${slug}-b`), backup);
    track(a, b);
    return { primary, backup, a, b, stack: await claudeStack(slug, a, b) };
  }
  async function withClaudeConfigDir(value: string | undefined, fn: () => Promise<void>) {
    const saved = process.env.CLAUDE_CONFIG_DIR;
    if (value === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = value;
    try {
      await fn();
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = saved;
    }
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("M1: pinning a Claude account to the config folder it already used keeps that folder's saved originals; only the .claude.json folder's records go", async () => {
    await withClaudeConfigDir(undefined, async () => {
      const primary = tmp("m1-pin-p");
      const H = tmp("m1-pin-h");
      const a = alias(unique("m1-pin-a"), primary);
      const b = unique("m1-pin-b");
      dbm.harnesses.insert({ id: b, kind: "claude-code", label: b, home: null, env: { HOME: H } } as never);
      track(a, b);
      const stack = await claudeStack("m1-pin", a, b);
      write(path.join(primary, "CLAUDE.md"), "primary\n");
      write(path.join(primary, ".claude.json"), JSON.stringify({ mcpServers: { docs: { command: "primary" } } }));
      write(path.join(H, ".claude", "CLAUDE.md"), "mine\n");
      write(path.join(H, ".claude.json"), JSON.stringify({ mcpServers: { docs: { command: "mine" } } }));
      await mirror.mirrorStack(stack, {});
      expect(readFileSync(path.join(H, ".claude", "CLAUDE.md"), "utf8")).toBe("primary\n");
      const p = await provenance();
      expect((await p.get(b, ".claude.json", "mcpServers.docs"))?.backupRef).toBeTruthy();

      // The user pins the account to the config folder it already used: only
      // the `.claude.json` folder moves (from H to H/.claude).
      dbm.harnesses.update(b, { home: path.join(H, ".claude"), env: {} });
      const preview = await mirror.previewMirror({ kind: "claude-code", members: [a, b], mirrorMode: "full" });
      expect(preview.plans[0]!.warnings.some((w) => w.startsWith(`this account's .claude.json folder changed from ${path.resolve(H)} to ${path.resolve(H, ".claude")}`))).toBe(true);
      expect(preview.plans[0]!.warnings.some((w) => w.startsWith("this account's config folder changed"))).toBe(false);
      // Dropping the .claude.json folder's saved original needs the confirmation (S2).
      expect(preview.overwrites).toBe(true);

      const result = await mirror.mirrorStack(stack, {});
      expect(result.warnings.some((w) => w.includes("this account's .claude.json folder changed") && w.includes("are dropped"))).toBe(true);
      // The old folder's .claude.json record and saved original are gone; the
      // new folder had no .claude.json, so what the mirror wrote there is an add.
      expect((await p.get(b, ".claude.json", "mcpServers.docs"))?.preexisted).toBe(false);
      expect((await p.get(b, ".claude.json", "mcpServers.docs"))?.backupRef).toBeNull();
      expect((await p.get(b, "CLAUDE.md"))?.backupRef).toBeTruthy();

      const restored = await mirror.restoreMirror(b);
      expect(restored.restored).toContain("CLAUDE.md");
      expect(readFileSync(path.join(H, ".claude", "CLAUDE.md"), "utf8")).toBe("mine\n");
      // The old folder's .claude.json was never touched by the drop.
      expect(JSON.parse(readFileSync(path.join(H, ".claude.json"), "utf8")).mcpServers.docs.command).toBe("primary");
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("M1: a symlinked spelling of the same folder is the same folder: nothing is dropped", async () => {
    const { primary, backup, a, b, stack } = await pairR2("m1-link");
    write(path.join(primary, "CLAUDE.md"), "primary\n");
    write(path.join(backup, "CLAUDE.md"), "mine\n");
    await mirror.mirrorStack(stack, {});
    const linkParent = tmp("m1-link-alias");
    const spelled = path.join(linkParent, "same");
    symlinkSync(backup, spelled);
    dbm.harnesses.update(b, { home: spelled });
    const preview = await mirror.previewMirror({ kind: "claude-code", members: [a, b], mirrorMode: "full" });
    expect(preview.plans[0]!.warnings.some((w) => w.includes("changed from"))).toBe(false);
    expect(preview.overwrites).toBe(false);
    const result = await mirror.mirrorStack(stack, {});
    expect(result.warnings.some((w) => w.includes("changed from"))).toBe(false);
    const restored = await mirror.restoreMirror(b);
    expect(restored.restored).toContain("CLAUDE.md");
    expect(readFileSync(path.join(backup, "CLAUDE.md"), "utf8")).toBe("mine\n");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("S2: a re-point that drops records asks for the confirmation even when nothing is overwritten; one with no records does not", async () => {
    const { primary, a, b, stack } = await pairR2("s2-confirm");
    write(path.join(primary, "skills", "s", "SKILL.md"), "# s");
    await mirror.mirrorStack(stack, {});
    expect(await (await provenance()).get(b, "skills/s/SKILL.md")).not.toBeNull();
    const moved = tmp("s2-confirm-new");
    dbm.harnesses.update(b, { home: moved });
    const preview = await mirror.previewMirror({ kind: "claude-code", members: [a, b], mirrorMode: "full" });
    const plan = preview.plans[0]!;
    expect(plan.backups).toEqual([]);
    expect(plan.files.remove).toEqual([]);
    expect(plan.keys.filter((k) => k.action === "remove")).toEqual([]);
    expect(plan.warnings.some((w) => w.includes("are dropped"))).toBe(true);
    expect(preview.overwrites).toBe(true);

    // An account whose recorded folder has no records: nothing to lose.
    const { primary: p2, a: a2, b: b2, stack: stack2 } = await pairR2("s2-norecords");
    mkdirSync(path.join(p2, "skills"), { recursive: true });
    await mirror.mirrorStack(stack2, {});
    expect(await (await provenance()).list(b2)).toEqual([]);
    expect(await (await sources()).get(b2)).not.toBeNull();
    dbm.harnesses.update(b2, { home: tmp("s2-norecords-new") });
    const quiet = await mirror.previewMirror({ kind: "claude-code", members: [a2, b2], mirrorMode: "full" });
    expect(quiet.plans[0]!.warnings.some((w) => w.includes("changed from"))).toBe(true);
    expect(quiet.overwrites).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("S1: a first run records the folders before its first write", async () => {
    const { primary, backup, b, stack } = await pairR2("s1-first");
    write(path.join(primary, "skills", "s", "SKILL.md"), "# s");
    const hold = mirror.holdMirrorForTests(b, "file-copied");
    const running = mirror.mirrorStack(stack, {});
    await hold.reached;
    try {
      // The skill is in place; a crash here must not leave rows with no folder pinned.
      expect(existsSync(path.join(backup, "skills", "s", "SKILL.md"))).toBe(true);
      expect((await (await sources()).get(b))?.backupRoot.split("\n")[0]).toBe(path.resolve(backup));
    } finally {
      hold.release();
      await running;
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("S1: a re-pointed run cut short after its first write keeps the new folder's saved original", async () => {
    const { primary, backup, b, stack } = await pairR2("s1-crash");
    write(path.join(primary, "CLAUDE.md"), "primary\n");
    write(path.join(backup, "CLAUDE.md"), "mine\n");
    await mirror.mirrorStack(stack, {});
    const moved = tmp("s1-crash-new");
    write(path.join(moved, "CLAUDE.md"), "new folder's own\n");
    dbm.harnesses.update(b, { home: moved });
    const p = await provenance();
    const src = await sources();
    const hold = mirror.holdMirrorForTests(b, "file-copied");
    const running = mirror.mirrorStack(stack, {});
    await hold.reached;
    // The crash point: the new folder's original is saved and overwritten.
    const crashRows = await p.list(b);
    const crashSources = await src.get(b);
    hold.release();
    await running;
    expect(crashSources?.backupRoot.split("\n")[0]).toBe(path.resolve(moved));
    expect(readFileSync(path.join(moved, "CLAUDE.md"), "utf8")).toBe("primary\n");
    // Put the database back to how the crash left it and run again.
    await p.deleteForHarness(b);
    for (const row of crashRows) await p.upsert(row);
    await src.set(crashSources!);
    const rerun = await mirror.mirrorStack(stack, {});
    expect(rerun.warnings.some((w) => w.includes("changed from"))).toBe(false);
    const restored = await mirror.restoreMirror(b);
    expect(restored.restored).toContain("CLAUDE.md");
    expect(readFileSync(path.join(moved, "CLAUDE.md"), "utf8")).toBe("new folder's own\n");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("S1: a re-pointed backup whose primary config folder is missing is skipped: no merge writes rows or originals the next run would drop", async () => {
    await withClaudeConfigDir(undefined, async () => {
      const PH = tmp("s1-skip-ph");
      const backup = tmp("s1-skip-b");
      const a = unique("s1-skip-a");
      // No folder of its own: config root PH/.claude, `.claude.json` in PH.
      dbm.harnesses.insert({ id: a, kind: "claude-code", label: a, home: null, env: { HOME: PH } } as never);
      const b = alias(unique("s1-skip-b"), backup);
      track(a, b);
      const stack = await claudeStack("s1-skip", a, b);
      write(path.join(PH, ".claude", "CLAUDE.md"), "rules\n");
      write(path.join(PH, ".claude.json"), JSON.stringify({ mcpServers: { docs: { command: "primary" } } }));
      await mirror.mirrorStack(stack, {});
      const { rmSync } = await import("node:fs");
      rmSync(path.join(PH, ".claude"), { recursive: true });
      const moved = tmp("s1-skip-new");
      const own = JSON.stringify({ mcpServers: { docs: { command: "mine" } } });
      write(path.join(moved, ".claude.json"), own);
      dbm.harnesses.update(b, { home: moved });
      const rowsBefore = (await (await provenance()).list(b)).length;
      const result = await mirror.mirrorStack(stack, {});
      expect(result.warnings.some((w) => w.includes("skipped: this account's config folder changed from") && w.includes("is not a directory"))).toBe(true);
      expect(readFileSync(path.join(moved, ".claude.json"), "utf8")).toBe(own);
      expect((await (await provenance()).list(b)).length).toBe(rowsBefore);
      expect((await (await sources()).get(b))?.backupRoot.split("\n")[0]).toBe(path.resolve(backup));
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("S3: Restore of an account that left its stack, whose recorded folder still exists elsewhere, refuses and keeps its records", async () => {
    await withClaudeConfigDir(undefined, async () => {
      const primary = tmp("s3-exists-p");
      const dirX = tmp("s3-exists-x");
      const dirY = tmp("s3-exists-y");
      const a = alias(unique("s3-exists-a"), primary);
      const b = unique("s3-exists-b");
      dbm.harnesses.insert({ id: b, kind: "claude-code", label: b, home: null, env: {} } as never);
      track(a, b);
      const stack = await claudeStack("s3-exists", a, b);
      write(path.join(primary, "CLAUDE.md"), "primary\n");
      write(path.join(dirX, "CLAUDE.md"), "mine\n");
      write(path.join(dirY, "CLAUDE.md"), "dirY's own\n");
      await withClaudeConfigDir(dirX, async () => {
        await mirror.mirrorStack(stack, {});
      });
      await stacks.harnessStacks.delete(stack.id);
      await withClaudeConfigDir(dirY, async () => {
        const refused = await mirror.restoreMirror(b);
        expect(refused.warnings.some((w) => w.startsWith("restore refused: this account's config folder is now") && w.includes("restore again"))).toBe(true);
        expect(refused.restored).toEqual([]);
        expect((await (await provenance()).list(b)).length).toBeGreaterThan(0);
        expect(readFileSync(path.join(dirY, "CLAUDE.md"), "utf8")).toBe("dirY's own\n");
      });
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("S7: a crash between an add's copy and its final row: a later primary deletion still removes the file", async () => {
    const { primary, backup, b, stack } = await pairR2("s7-del");
    write(path.join(primary, "skills", "s", "SKILL.md"), "# s");
    const p = await provenance();
    const hold = mirror.holdMirrorForTests(b, "file-copied");
    const running = mirror.mirrorStack(stack, {});
    await hold.reached;
    const intent = await p.get(b, "skills/s/SKILL.md");
    hold.release();
    await running;
    expect(intent?.srcMtimeMs).toBeNull();
    expect(intent?.valueHash).toBeTruthy();
    await p.upsert(intent!);
    const { rmSync } = await import("node:fs");
    rmSync(path.join(primary, "skills", "s"), { recursive: true });
    const result = await mirror.mirrorStack(stack, {});
    expect(result.warnings.some((w) => w.includes("edited on this account"))).toBe(false);
    expect(existsSync(path.join(backup, "skills", "s", "SKILL.md"))).toBe(false);
    expect(await p.get(b, "skills/s/SKILL.md")).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("S7: Restore right after such a crash removes the added file", async () => {
    const { primary, backup, b, stack } = await pairR2("s7-restore");
    write(path.join(primary, "skills", "s", "SKILL.md"), "# s");
    const p = await provenance();
    const hold = mirror.holdMirrorForTests(b, "file-copied");
    const running = mirror.mirrorStack(stack, {});
    await hold.reached;
    const intent = await p.get(b, "skills/s/SKILL.md");
    hold.release();
    await running;
    await p.upsert(intent!);
    const restored = await mirror.restoreMirror(b);
    expect(restored.removed).toContain("skills/s/SKILL.md");
    expect(existsSync(path.join(backup, "skills", "s", "SKILL.md"))).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("S8: one unreadable sub-folder is a skip: the rest of the entry mirrors, deletions propagate, its own files stay", async () => {
    const { primary, backup, stack } = await pairR2("s8-dir");
    write(path.join(primary, "skills", "a-locked", "SKILL.md"), "# locked");
    write(path.join(primary, "skills", "b-fine", "SKILL.md"), "# fine");
    write(path.join(primary, "skills", "c-gone", "SKILL.md"), "# gone");
    await mirror.mirrorStack(stack, {});
    const { rmSync } = await import("node:fs");
    rmSync(path.join(primary, "skills", "c-gone"), { recursive: true });
    write(path.join(primary, "skills", "b-fine", "SKILL.md"), "# fine v2");
    chmodSync(path.join(primary, "skills", "a-locked"), 0o000);
    try {
      const result = await mirror.mirrorStack(stack, {});
      expect(result.warnings.some((w) => w.includes("skills: could not read skills/a-locked (EACCES)"))).toBe(true);
      expect(readFileSync(path.join(backup, "skills", "b-fine", "SKILL.md"), "utf8")).toBe("# fine v2");
      expect(existsSync(path.join(backup, "skills", "c-gone", "SKILL.md"))).toBe(false);
      expect(readFileSync(path.join(backup, "skills", "a-locked", "SKILL.md"), "utf8")).toBe("# locked");
    } finally {
      chmodSync(path.join(primary, "skills", "a-locked"), 0o700);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("S8: a plugin payload with an unreadable sub-folder is incomplete: the registry is left untouched", async () => {
    const { primary, backup, stack } = await pairR2("s8-registry");
    const cache = path.join(primary, "plugins", "cache", "mk");
    write(path.join(cache, "ok", "1.0.0", "plugin.json"), "{}");
    write(path.join(cache, "locked", "1.0.0", "plugin.json"), "{}");
    write(path.join(primary, "plugins", "installed_plugins.json"), JSON.stringify({
      version: 2,
      plugins: { "ok@mk": [{ scope: "user", installPath: path.join(cache, "ok", "1.0.0") }] },
    }));
    chmodSync(path.join(cache, "locked"), 0o000);
    try {
      const result = await mirror.mirrorStack(stack, {});
      expect(existsSync(path.join(backup, "plugins", "cache", "mk", "ok", "1.0.0", "plugin.json"))).toBe(true);
      expect(result.warnings.some((w) => w.includes("plugins/installed_plugins.json: the plugins/cache copy was incomplete"))).toBe(true);
      expect(existsSync(path.join(backup, "plugins", "installed_plugins.json"))).toBe(false);
    } finally {
      chmodSync(path.join(cache, "locked"), 0o700);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("N7: removing the first top-level key keeps the file's header comment; the key's own comment goes with it", async () => {
    const pHome = tmp("n7-p");
    const bHome = tmp("n7-b");
    const a = codexAlias(unique("n7-a"), pHome);
    const b = codexAlias(unique("n7-b"), bHome);
    track(a, b);
    const stack = await stacks.harnessStacks.create({ label: "n7", kind: "codex", members: [a, b], mirrorMode: "full" });
    stackIds.push(stack.id);
    const pRoot = path.join(pHome, ".codex");
    const bRoot = path.join(bHome, ".codex");
    write(path.join(pRoot, "config.toml"), ['model = "gpt-5"', 'approval_policy = "never"', ""].join("\n"));
    await mirror.mirrorStack(stack, {});
    // The account's owner annotates the mirrored file: a header for the file
    // and a comment on the first key. Comments do not change a key's value.
    const mirrored = readFileSync(path.join(bRoot, "config.toml"), "utf8");
    writeFileSync(path.join(bRoot, "config.toml"), `# notes on this account\n\n# the model\n${mirrored}`);
    write(path.join(pRoot, "config.toml"), ['approval_policy = "never"', ""].join("\n"));
    await mirror.mirrorStack(stack, {});
    const after = readFileSync(path.join(bRoot, "config.toml"), "utf8");
    expect(after.startsWith("# notes on this account\n\n")).toBe(true);
    expect(after).not.toContain("# the model");
    expect((Bun.TOML.parse(after) as Record<string, unknown>).model).toBeUndefined();
    expect((Bun.TOML.parse(after) as Record<string, unknown>).approval_policy).toBe("never");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("N7: Restore removing the first top-level key keeps the file's header comment", async () => {
    const pHome = tmp("n7r-p");
    const bHome = tmp("n7r-b");
    const a = codexAlias(unique("n7r-a"), pHome);
    const b = codexAlias(unique("n7r-b"), bHome);
    track(a, b);
    const stack = await stacks.harnessStacks.create({ label: "n7r", kind: "codex", members: [a, b], mirrorMode: "full" });
    stackIds.push(stack.id);
    write(path.join(pHome, ".codex", "config.toml"), ['model = "gpt-5"', ""].join("\n"));
    write(path.join(bHome, ".codex", "config.toml"), ['own_setting = 1', ""].join("\n"));
    await mirror.mirrorStack(stack, {});
    const file = path.join(bHome, ".codex", "config.toml");
    const mirrored = readFileSync(file, "utf8");
    expect(mirrored.startsWith('model = "gpt-5"')).toBe(true);
    writeFileSync(file, `# notes on this account\n\n${mirrored}`);
    const restored = await mirror.restoreMirror(b);
    expect(restored.removed).toContain("config.toml:model");
    const after = readFileSync(file, "utf8");
    expect(after.startsWith("# notes on this account\n\n")).toBe(true);
    expect(Bun.TOML.parse(after)).toEqual({ own_setting: 1 });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("N8: an own copy over the backup limit is planned and run as the same skip, never as an update", async () => {
    const { primary, backup, a, b, stack } = await pairR2("n8-limit");
    const { truncateSync } = await import("node:fs");
    const rel = path.join("plugins", "cache", "mk", "plug", "1.0.0", "asset.bin");
    write(path.join(primary, rel), "");
    truncateSync(path.join(primary, rel), 65 * 1024 * 1024 + 1);
    write(path.join(backup, rel), "");
    truncateSync(path.join(backup, rel), 65 * 1024 * 1024);
    const reason = "this account's own copy is larger than the 64 MB backup limit — not updated";
    const preview = await mirror.previewMirror({ kind: "claude-code", members: [a, b], mirrorMode: "full" });
    const plan = preview.plans[0]!;
    expect(plan.files.update).not.toContain(rel);
    expect(plan.backups).not.toContain(rel);
    expect(plan.warnings).toContain(`plugins/cache: ${reason}`);
    const result = await mirror.mirrorStack(stack, {});
    expect(result.warnings.some((w) => w.endsWith(`plugins/cache: ${reason}`))).toBe(true);
    expect(result.warnings.some((w) => w.includes("could not be copied"))).toBe(false);
    expect(statSync(path.join(backup, rel)).size).toBe(65 * 1024 * 1024);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("N9: Restore removes a merged file the mirror created instead of leaving it empty; an account's own file stays", async () => {
    const { primary, backup, b, stack } = await pairR2("n9-json");
    write(path.join(primary, "settings.json"), JSON.stringify({ model: "opus" }));
    write(path.join(primary, ".claude.json"), JSON.stringify({ mcpServers: { docs: { command: "d" } } }));
    write(path.join(backup, ".claude.json"), JSON.stringify({ numStartups: 1 }));
    await mirror.mirrorStack(stack, {});
    expect(existsSync(path.join(backup, "settings.json"))).toBe(true);
    const restored = await mirror.restoreMirror(b);
    expect(restored.removed).toEqual(expect.arrayContaining(["settings.json:model", "settings.json"]));
    expect(existsSync(path.join(backup, "settings.json"))).toBe(false);
    // The account's own .claude.json stays, with its own keys.
    expect(JSON.parse(readFileSync(path.join(backup, ".claude.json"), "utf8")).numStartups).toBe(1);

    const pHome = tmp("n9-toml-p");
    const bHome = tmp("n9-toml-b");
    const ca = codexAlias(unique("n9-toml-a"), pHome);
    const cb = codexAlias(unique("n9-toml-b"), bHome);
    track(ca, cb);
    const cstack = await stacks.harnessStacks.create({ label: "n9-toml", kind: "codex", members: [ca, cb], mirrorMode: "full" });
    stackIds.push(cstack.id);
    write(path.join(pHome, ".codex", "config.toml"), ['model = "gpt-5"', ""].join("\n"));
    await mirror.mirrorStack(cstack, {});
    expect(existsSync(path.join(bHome, ".codex", "config.toml"))).toBe(true);
    const restoredToml = await mirror.restoreMirror(cb);
    expect(restoredToml.removed).toContain("config.toml");
    expect(existsSync(path.join(bHome, ".codex", "config.toml"))).toBe(false);
  });

  // Review round 4.
  async function codexPairR4(slug: string) {
    const pHome = tmp(`${slug}-p`);
    const bHome = tmp(`${slug}-b`);
    const a = codexAlias(unique(`${slug}-a`), pHome);
    const b = codexAlias(unique(`${slug}-b`), bHome);
    track(a, b);
    const stack = await stacks.harnessStacks.create({ label: slug, kind: "codex", members: [a, b], mirrorMode: "full" });
    stackIds.push(stack.id);
    return { pRoot: path.join(pHome, ".codex"), bRoot: path.join(bHome, ".codex"), a, b, stack };
  }
  const createdKey = async () => (await import("./harness-mirror-provenance.ts")).CREATED_FILE_KEY;

  test.skipIf(AGETOR_WINDOWS_SKIP)("B1: Restore keeps an account's own comment-only config.toml, comments included; only the mirror's key goes", async () => {
    const { pRoot, bRoot, b, stack } = await codexPairR4("b1-toml");
    write(path.join(bRoot, "config.toml"), "# my codex notes\n");
    write(path.join(pRoot, "config.toml"), 'model = "gpt-5"\n');
    await mirror.mirrorStack(stack, {});
    expect(readFileSync(path.join(bRoot, "config.toml"), "utf8")).toBe('# my codex notes\n\nmodel = "gpt-5"\n');
    expect(await (await provenance()).get(b, "config.toml", await createdKey())).toBeNull();
    const restored = await mirror.restoreMirror(b);
    expect(restored.removed).toEqual(["config.toml:model"]);
    expect(readFileSync(path.join(bRoot, "config.toml"), "utf8")).toBe("# my codex notes\n");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("B1: Restore keeps an account's own {} settings.json", async () => {
    const { primary, backup, b, stack } = await pairR2("b1-json");
    write(path.join(backup, "settings.json"), "{}\n");
    write(path.join(primary, "settings.json"), JSON.stringify({ model: "opus" }));
    await mirror.mirrorStack(stack, {});
    expect(JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"))).toEqual({ model: "opus" });
    const restored = await mirror.restoreMirror(b);
    expect(restored.removed).toEqual(["settings.json:model"]);
    expect(JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"))).toEqual({});
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("B1: a merged file the mirror created carries a marker no other reader sees, and Restore removes the file after later runs", async () => {
    const { primary, backup, a, b, stack } = await pairR2("b1-marker");
    write(path.join(primary, "settings.json"), JSON.stringify({ model: "opus" }));
    write(path.join(primary, "CLAUDE.md"), "primary\n");
    write(path.join(backup, "CLAUDE.md"), "mine\n");
    await mirror.mirrorStack(stack, {});
    const p = await provenance();
    const marker = await p.get(b, "settings.json", await createdKey());
    expect(marker?.scope).toBe("file");
    expect(marker?.preexisted).toBe(false);
    const text = readFileSync(path.join(backup, "settings.json"), "utf8");

    // The next run's merge, copy propagation and preview pass it by.
    const preview = await mirror.previewMirror({ kind: "claude-code", members: [a, b], mirrorMode: "full" });
    const plan = preview.plans[0]!;
    expect([...plan.files.add, ...plan.files.update, ...plan.files.remove]).toEqual([]);
    expect(plan.keys).toEqual([]);
    expect(preview.overwrites).toBe(false);
    const again = await mirror.mirrorStack(stack, {});
    expect(again.copied).toEqual([]);
    expect(again.warnings).toEqual([]);
    expect(readFileSync(path.join(backup, "settings.json"), "utf8")).toBe(text);
    expect(await p.get(b, "settings.json", await createdKey())).not.toBeNull();

    // An edit that drops the config folder's records counts real records only.
    const current = dbm.harnesses.get(b)!;
    const drops = await mirror.mirrorRecordsAffectedByEdit(current, { ...current, home: tmp("b1-marker-new") });
    expect(drops?.[0]?.records).toBe((await p.list(b)).filter((r) => r.scope === "key" || r.key === "").length);
    expect(drops?.[0]?.records).toBe(2);

    const restored = await mirror.restoreMirror(b);
    expect(restored.removed).toEqual(expect.arrayContaining(["settings.json:model", "settings.json"]));
    expect(restored.restored).toContain("CLAUDE.md");
    expect(existsSync(path.join(backup, "settings.json"))).toBe(false);
    expect(await p.list(b)).toEqual([]);
    const { harnessIdsWithProvenance } = await import("./harness-mirror-provenance.ts");
    expect(await harnessIdsWithProvenance()).not.toContain(b);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("B1: no marker (a row from before it), or a file the account rewrote, is never removed by Restore", async () => {
    const p = await provenance();
    const KEY = await createdKey();
    // A record from before the marker existed: the file is kept as `{}`.
    const legacy = await pairR2("b1-legacy");
    write(path.join(legacy.primary, "settings.json"), JSON.stringify({ model: "opus" }));
    await mirror.mirrorStack(legacy.stack, {});
    await p.remove(legacy.b, "settings.json", KEY);
    const r1 = await mirror.restoreMirror(legacy.b);
    expect(r1.removed).toEqual(["settings.json:model"]);
    expect(JSON.parse(readFileSync(path.join(legacy.backup, "settings.json"), "utf8"))).toEqual({});

    // The account rewrote the file after the run (same keys, its own layout):
    // Restore keeps it.
    const rewrote = await pairR2("b1-rewrote");
    write(path.join(rewrote.primary, "settings.json"), JSON.stringify({ model: "opus" }));
    await mirror.mirrorStack(rewrote.stack, {});
    writeFileSync(path.join(rewrote.backup, "settings.json"), '{"model":"opus"}');
    const r2 = await mirror.restoreMirror(rewrote.b);
    expect(r2.removed).toEqual(["settings.json:model"]);
    expect(existsSync(path.join(rewrote.backup, "settings.json"))).toBe(true);

    // A run that finds the file rewritten forgets the marker.
    const rerun = await pairR2("b1-rerun");
    write(path.join(rerun.primary, "settings.json"), JSON.stringify({ model: "opus" }));
    await mirror.mirrorStack(rerun.stack, {});
    writeFileSync(path.join(rerun.backup, "settings.json"), '{"model":"opus"}');
    await mirror.mirrorStack(rerun.stack, {});
    expect(await p.get(rerun.b, "settings.json", KEY)).toBeNull();
    expect(await p.get(rerun.b, "settings.json", "model")).not.toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("B1: the marker goes once the mirror owns no key of its file", async () => {
    const { primary, backup, b, stack } = await pairR2("b1-sweep");
    write(path.join(primary, "settings.json"), JSON.stringify({ model: "opus" }));
    await mirror.mirrorStack(stack, {});
    const { rmSync } = await import("node:fs");
    rmSync(path.join(primary, "settings.json"));
    await mirror.mirrorStack(stack, {});
    expect(JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"))).toEqual({});
    expect(await (await provenance()).listForPath(b, "settings.json")).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("B2: the backup's header comment survives the primary setting its first key; a second run changes nothing; Restore puts the key back under it", async () => {
    const { pRoot, bRoot, b, stack } = await codexPairR4("b2-first");
    write(path.join(bRoot, "config.toml"), '# HEADER\n\nmodel = "o3"\n');
    write(path.join(pRoot, "config.toml"), 'model = "gpt-5"\n');
    await mirror.mirrorStack(stack, {});
    const file = path.join(bRoot, "config.toml");
    expect(readFileSync(file, "utf8")).toBe('# HEADER\n\nmodel = "gpt-5"\n');
    const again = await mirror.mirrorStack(stack, {});
    expect(again.copied).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe('# HEADER\n\nmodel = "gpt-5"\n');
    const restored = await mirror.restoreMirror(b);
    expect(restored.restored).toEqual(["config.toml:model"]);
    expect(readFileSync(file, "utf8")).toBe('# HEADER\n\nmodel = "o3"\n');
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("B2: a comment-only top block stays above the keys the primary adds, once; Restore leaves it", async () => {
    const { pRoot, bRoot, b, stack } = await codexPairR4("b2-comments");
    const own = "# my notes\n# second line\n\n[tui]\nnotifications = true\n";
    write(path.join(bRoot, "config.toml"), own);
    write(path.join(pRoot, "config.toml"), 'model = "gpt-5"\napproval_policy = "never"\n');
    await mirror.mirrorStack(stack, {});
    const file = path.join(bRoot, "config.toml");
    const merged = '# my notes\n# second line\n\nmodel = "gpt-5"\napproval_policy = "never"\n\n[tui]\nnotifications = true\n';
    expect(readFileSync(file, "utf8")).toBe(merged);
    const again = await mirror.mirrorStack(stack, {});
    expect(again.copied).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe(merged);
    await mirror.restoreMirror(b);
    expect(readFileSync(file, "utf8")).toBe(own);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("B2: the backup's own header wins over the primary's; the primary's crosses only to a backup with none; both are stable", async () => {
    const both = await codexPairR4("b2-both");
    write(path.join(both.bRoot, "config.toml"), '# backup header\n\nmodel = "o3"\nown = 1\n');
    write(path.join(both.pRoot, "config.toml"), '# primary header\n\n# the model\nmodel = "gpt-5"\n');
    await mirror.mirrorStack(both.stack, {});
    const expected = '# backup header\n\n# the model\nmodel = "gpt-5"\nown = 1\n';
    expect(readFileSync(path.join(both.bRoot, "config.toml"), "utf8")).toBe(expected);
    await mirror.mirrorStack(both.stack, {});
    expect(readFileSync(path.join(both.bRoot, "config.toml"), "utf8")).toBe(expected);

    const fresh = await codexPairR4("b2-fresh");
    write(path.join(fresh.bRoot, "config.toml"), "own = 1\n");
    write(path.join(fresh.pRoot, "config.toml"), '# primary header\n\nmodel = "gpt-5"\n');
    await mirror.mirrorStack(fresh.stack, {});
    const crossed = '# primary header\n\nmodel = "gpt-5"\nown = 1\n';
    expect(readFileSync(path.join(fresh.bRoot, "config.toml"), "utf8")).toBe(crossed);
    await mirror.mirrorStack(fresh.stack, {});
    expect(readFileSync(path.join(fresh.bRoot, "config.toml"), "utf8")).toBe(crossed);
  });

  /** Run a mirror that "crashes" between a copied file's rename and its final
   *  row: the database is put back to what it held at that point. */
  async function crashAfterCopy(b: string, stack: Parameters<typeof mirror.mirrorStack>[0]) {
    const p = await provenance();
    const hold = mirror.holdMirrorForTests(b, "file-copied");
    const running = mirror.mirrorStack(stack, {});
    await hold.reached;
    const rows = await p.list(b);
    hold.release();
    await running;
    await p.deleteForHarness(b);
    for (const row of rows) await p.upsert(row);
    return rows;
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("B3: a crash between an update's copy and its final row: Restore puts the original back", async () => {
    const { primary, backup, b, stack } = await pairR2("b3-restore");
    write(path.join(primary, "CLAUDE.md"), "primary\n");
    write(path.join(backup, "CLAUDE.md"), "mine\n");
    const rows = await crashAfterCopy(b, stack);
    const intent = rows.find((r) => r.path === "CLAUDE.md")!;
    expect(intent.srcMtimeMs).toBeNull();
    expect(intent.backupRef).toBeTruthy();
    expect(readFileSync(path.join(backup, "CLAUDE.md"), "utf8")).toBe("primary\n");
    const restored = await mirror.restoreMirror(b);
    expect(restored.kept).toEqual([]);
    expect(restored.restored).toContain("CLAUDE.md");
    expect(readFileSync(path.join(backup, "CLAUDE.md"), "utf8")).toBe("mine\n");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("B3: after such a crash the primary deletes the file: the next run leaves it, and Restore puts the original back", async () => {
    const { primary, backup, b, stack } = await pairR2("b3-delete");
    write(path.join(primary, "CLAUDE.md"), "primary\n");
    write(path.join(backup, "CLAUDE.md"), "mine\n");
    await crashAfterCopy(b, stack);
    const { rmSync } = await import("node:fs");
    rmSync(path.join(primary, "CLAUDE.md"));
    const result = await mirror.mirrorStack(stack, {});
    expect(result.warnings.some((w) => w.includes("edited on this account"))).toBe(false);
    const restored = await mirror.restoreMirror(b);
    expect(restored.kept).toEqual([]);
    expect(restored.restored).toContain("CLAUDE.md");
    expect(readFileSync(path.join(backup, "CLAUDE.md"), "utf8")).toBe("mine\n");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("B5: an unreadable sub-folder is reported once, never also in the skipped-entries count", async () => {
    const { primary, stack } = await pairR2("b5-once");
    write(path.join(primary, "skills", "a-locked", "SKILL.md"), "# locked");
    write(path.join(primary, "skills", "b-fine", "SKILL.md"), "# fine");
    // One genuinely skipped entry: a symlink inside a skill.
    symlinkSync(path.join(primary, "skills", "b-fine", "SKILL.md"), path.join(primary, "skills", "b-fine", "alias.md"));
    chmodSync(path.join(primary, "skills", "a-locked"), 0o000);
    try {
      const result = await mirror.mirrorStack(stack, {});
      expect(result.warnings.filter((w) => w.includes("skills/a-locked")).length).toBe(1);
      expect(result.warnings.some((w) => w.includes("skills: could not read skills/a-locked (EACCES)"))).toBe(true);
      expect(result.warnings.some((w) => w.includes("skills: skipped 1 entry ("))).toBe(true);
      expect(result.warnings.some((w) => w.includes("skills: skipped 2 entries"))).toBe(false);
    } finally {
      chmodSync(path.join(primary, "skills", "a-locked"), 0o700);
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("an account edit that would drop its mirror records (mirrorRecordsAffectedByEdit)", () => {
  const dirs: string[] = [];
  const accounts: string[] = [];
  const stackIds: string[] = [];
  afterAll(async () => {
    const { rmSync } = await import("node:fs");
    for (const id of stackIds) {
      try {
        await stacks.harnessStacks.delete(id);
      } catch {
        // Already gone.
      }
    }
    for (const id of accounts) {
      await mirror.deleteMirrorStateForHarness(id);
      try {
        dbm.harnesses.delete(id);
      } catch {
        // Already gone.
      }
    }
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
  const tmp = (slug: string) => {
    const dir = mkdtempSync(path.join(ROOT, `agetor-edit-drop-${slug}-`));
    dirs.push(dir);
    return dir;
  };
  async function pair(slug: string, backupRow?: { home: string | null; env: Record<string, string> }) {
    const primary = tmp(`${slug}-p`);
    const backup = tmp(`${slug}-b`);
    const a = alias(unique(`${slug}-a`), primary);
    const b = unique(`${slug}-b`);
    dbm.harnesses.insert({ id: b, kind: "claude-code", label: `Label ${slug}`, ...(backupRow ?? { home: backup, env: {} }) } as never);
    accounts.push(a, b);
    const stack = await stacks.harnessStacks.create({ label: slug, kind: "claude-code", members: [a, b], mirrorMode: "full" });
    stackIds.push(stack.id);
    return { primary, backup, a, b, stack };
  }
  const edited = (id: string, patch: { home?: string | null; env?: Record<string, string> }) => {
    const current = dbm.harnesses.get(id)!;
    return {
      current,
      patched: {
        ...current,
        home: patch.home !== undefined ? patch.home : current.home,
        env: patch.env ?? current.env,
      },
    };
  };

  test.skipIf(AGETOR_WINDOWS_SKIP)("re-pointing a backup with records names the moved config folder and counts its records and saved originals", async () => {
    const { primary, backup, b, stack } = await pair("moved");
    write(path.join(primary, "CLAUDE.md"), "primary\n");
    write(path.join(primary, "skills", "s", "SKILL.md"), "# s");
    write(path.join(backup, "CLAUDE.md"), "mine\n");
    await mirror.mirrorStack(stack, {});
    const moved = tmp("moved-new");
    const { current, patched } = edited(b, { home: moved });
    const drops = await mirror.mirrorRecordsAffectedByEdit(current, patched);
    expect(drops).not.toBeNull();
    expect(drops!.map((d) => d.what)).toContain("config folder");
    const config = drops!.find((d) => d.what === "config folder")!;
    expect(config.was).toBe(path.resolve(backup));
    expect(config.now).toBe(path.resolve(moved));
    expect(config.records).toBeGreaterThanOrEqual(2);
    expect(config.savedOriginals).toBe(1);
    const sentence = mirror.describeMirrorEditDrop(current.label, drops!);
    expect(sentence).toContain("Label moved's config folder");
    expect(sentence).toContain(path.resolve(backup));
    expect(sentence).toContain("1 saved original");
    // Computing it changes nothing.
    expect(dbm.harnesses.get(b)?.home).toBe(backup);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an edit that keeps the folders, or touches neither home nor the root env, drops nothing", async () => {
    const { primary, backup, b, stack } = await pair("kept");
    write(path.join(primary, "CLAUDE.md"), "primary\n");
    write(path.join(backup, "CLAUDE.md"), "mine\n");
    await mirror.mirrorStack(stack, {});
    const same = edited(b, {});
    expect(await mirror.mirrorRecordsAffectedByEdit(same.current, same.patched)).toBeNull();
    const unrelatedEnv = edited(b, { env: { FOO: "bar" } });
    expect(await mirror.mirrorRecordsAffectedByEdit(unrelatedEnv.current, unrelatedEnv.patched)).toBeNull();
    const linkParent = tmp("kept-alias");
    const spelled = path.join(linkParent, "same");
    symlinkSync(backup, spelled);
    const viaLink = edited(b, { home: spelled });
    expect(await mirror.mirrorRecordsAffectedByEdit(viaLink.current, viaLink.patched)).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an account with no mirror records is never asked", async () => {
    const { primary, b, stack } = await pair("none");
    mkdirSync(path.join(primary, "skills"), { recursive: true });
    await mirror.mirrorStack(stack, {});
    expect(await (await import("./harness-mirror-provenance.ts")).mirrorProvenance.list(b)).toEqual([]);
    const { current, patched } = edited(b, { home: tmp("none-new") });
    expect(await mirror.mirrorRecordsAffectedByEdit(current, patched)).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a recorded folder the account already disagrees with (the core's environment moved it) is listed once an edit changes the root settings: the next run drops it too", async () => {
    const saved = process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CLAUDE_CONFIG_DIR;
    try {
      const H = tmp("env-h");
      const { primary, b, stack } = await pair("env", { home: null, env: { HOME: H } });
      write(path.join(primary, "CLAUDE.md"), "primary\n");
      write(path.join(primary, ".claude.json"), JSON.stringify({ mcpServers: { docs: { command: "primary" } } }));
      write(path.join(H, ".claude", "CLAUDE.md"), "mine\n");
      write(path.join(H, ".claude.json"), JSON.stringify({ mcpServers: { docs: { command: "mine" } } }));
      await mirror.mirrorStack(stack, {});
      // The record names another (existing) config folder under the same
      // settings: the next run skips the account, it drops nothing.
      const { mirrorSources } = await import("./harness-mirror-provenance.ts");
      const row = (await mirrorSources.get(b))!;
      const elsewhere = tmp("env-elsewhere");
      await mirrorSources.set({ ...row, backupRoot: [path.resolve(elsewhere), row.backupRoot.split("\n")[1]!].join("\n") });
      const relabel = edited(b, {});
      expect(await mirror.mirrorRecordsAffectedByEdit(relabel.current, { ...relabel.patched, label: "renamed" })).toBeNull();
      const unrelated = edited(b, { env: { HOME: H, FOO: "bar" } });
      expect(await mirror.mirrorRecordsAffectedByEdit(unrelated.current, unrelated.patched)).toBeNull();
      // Pinning the config folder it already uses moves the .claude.json
      // folder, and with the root settings changed the next run no longer
      // skips: it drops the config line's records as well (mirrorOne compares
      // the recorded folders with the edited account's), so both are listed.
      const pin = edited(b, { home: path.join(H, ".claude"), env: {} });
      const drops = await mirror.mirrorRecordsAffectedByEdit(pin.current, pin.patched);
      expect(drops?.map((d) => d.what).sort()).toEqual([".claude.json folder", "config folder"]);
      expect(drops!.find((d) => d.what === "config folder")!.was).toBe(path.resolve(elsewhere));
      // Which is what the run after that save does.
      dbm.harnesses.update(b, { home: path.join(H, ".claude"), env: {} });
      const p = (await import("./harness-mirror-provenance.ts")).mirrorProvenance;
      expect((await p.get(b, "CLAUDE.md"))?.backupRef).toBeTruthy();
      const result = await mirror.mirrorStack(stack, {});
      expect(result.warnings.some((w) => w.includes(`this account's config folder changed from ${path.resolve(elsewhere)}`))).toBe(true);
      expect(result.warnings.some((w) => w.includes("this account's .claude.json folder changed from"))).toBe(true);
      // The config root's record and saved original went with the drop.
      expect((await p.get(b, "CLAUDE.md"))?.backupRef ?? null).toBeNull();
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = saved;
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an edit back to the recorded settings drops nothing even when the core's environment moved that folder (the next run skips instead)", async () => {
    const saved = process.env.CLAUDE_CONFIG_DIR;
    try {
      const X = tmp("back-x");
      const Y = tmp("back-y");
      const Z = tmp("back-z");
      process.env.CLAUDE_CONFIG_DIR = X;
      const { primary, a, b, stack } = await pair("back", { home: null, env: {} });
      write(path.join(primary, "CLAUDE.md"), "primary\n");
      write(path.join(X, "CLAUDE.md"), "mine\n");
      await mirror.mirrorStack(stack, {});
      // A confirmed edit no mirror has run after, then a core started under
      // another CLAUDE_CONFIG_DIR.
      dbm.harnesses.update(b, { home: Z });
      process.env.CLAUDE_CONFIG_DIR = Y;
      const back = edited(b, { home: null });
      expect(await mirror.mirrorRecordsAffectedByEdit(back.current, back.patched)).toBeNull();
      // Which is what the mirror then does: it skips the account.
      dbm.harnesses.update(b, { home: null });
      const preview = await mirror.previewMirror({ kind: "claude-code", members: [a, b], mirrorMode: "full" });
      expect(preview.plans[0]!.warnings.some((w) => w.startsWith("skipped: this account's config folder is now"))).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = saved;
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("pinning a Claude account to the config folder it already used names only its .claude.json folder", async () => {
    const saved = process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CLAUDE_CONFIG_DIR;
    try {
      const H = tmp("pin-h");
      const { primary, b, stack } = await pair("pin", { home: null, env: { HOME: H } });
      write(path.join(primary, "CLAUDE.md"), "primary\n");
      write(path.join(primary, ".claude.json"), JSON.stringify({ mcpServers: { docs: { command: "primary" } } }));
      write(path.join(H, ".claude", "CLAUDE.md"), "mine\n");
      write(path.join(H, ".claude.json"), JSON.stringify({ mcpServers: { docs: { command: "mine" } } }));
      await mirror.mirrorStack(stack, {});
      const { current, patched } = edited(b, { home: path.join(H, ".claude"), env: {} });
      const drops = await mirror.mirrorRecordsAffectedByEdit(current, patched);
      expect(drops?.map((d) => d.what)).toEqual([".claude.json folder"]);
      expect(drops![0]!.savedOriginals).toBe(1);
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = saved;
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("skill switches, per-repository server on/off lists and the account lock", () => {
  const provs = async () => (await import("./harness-mirror-provenance.ts")).mirrorProvenance;
  const readJson = (root: string, rel: string) => JSON.parse(readFileSync(path.join(root, rel), "utf8"));
  const repo = "/work/repo.one";
  type Toggles = { disabledMcpServers?: unknown; enabledMcpServers?: unknown };
  const setToggles = (root: string, toggles: Toggles, extra: Record<string, unknown> = {}) =>
    write(path.join(root, ".claude.json"), JSON.stringify({ projects: { [repo]: { ...extra, ...toggles } } }));
  const toggles = (root: string): Toggles => readJson(root, ".claude.json").projects[repo];
  const keyOf = (list: string, name: string) => `projects.${repo}.${list}.${name}`;
  const planOf = async (a: string, b: string, mirrorMode: "full" | "safe" = "full") => {
    const preview = await mirror.previewMirror({ kind: "claude-code", members: [a, b], mirrorMode });
    return { ...preview.plans[0]!, overwrites: preview.overwrites };
  };

  for (const mode of ["full", "safe"] as const) {
    test.skipIf(AGETOR_WINDOWS_SKIP)(`skillOverrides merge, propagate and restore per name (${mode} mode)`, async () => {
      const { primary, backup, a, b, stack } = await claudePair(`skills-${mode}`, mode);
      write(path.join(primary, "settings.json"), JSON.stringify({
        skillOverrides: { added: "off", shared: "name-only" }, hooks: { Stop: [] }, permissions: { allow: ["Bash"] },
      }));
      write(path.join(backup, "settings.json"), JSON.stringify({ skillOverrides: { own: "off", shared: "off" } }));

      const plan = await planOf(a, b, mode);
      const skillKeys = plan.keys.filter((k) => k.key.startsWith("skillOverrides"));
      expect(skillKeys).toEqual([
        { file: "settings.json", key: "skillOverrides.added", action: "add" },
        { file: "settings.json", key: "skillOverrides.shared", action: "update" },
      ]);
      expect(plan.backups).toContain("settings.json:skillOverrides.shared");
      expect(plan.overwrites).toBe(true);

      await mirror.mirrorStack(stack, {});
      const merged = readJson(backup, "settings.json");
      expect(merged.skillOverrides).toEqual({ own: "off", added: "off", shared: "name-only" });
      expect("hooks" in merged).toBe(mode === "full");
      expect("permissions" in merged).toBe(mode === "full");
      const p = await provs();
      expect((await p.get(b, "settings.json", "skillOverrides.added"))?.preexisted).toBe(false);
      expect((await p.get(b, "settings.json", "skillOverrides.shared"))?.preexisted).toBe(true);
      expect(await p.get(b, "settings.json", "skillOverrides.own")).toBeNull();

      const before = readFileSync(path.join(backup, "settings.json"), "utf8");
      const restored = await mirror.restoreMirror(b);
      expect(restored.restored).toContain("settings.json:skillOverrides.shared");
      expect(readJson(backup, "settings.json").skillOverrides).toEqual({ own: "off", shared: "off" });

      // The primary drops everything: what the mirror added leaves, and what it replaced is the account's own again.
      await mirror.mirrorStack(stack, {});
      expect(JSON.parse(before)).toEqual(readJson(backup, "settings.json"));
      write(path.join(primary, "settings.json"), JSON.stringify({}));
      await mirror.mirrorStack(stack, {});
      expect(readJson(backup, "settings.json").skillOverrides).toEqual({ own: "off", shared: "off" });
    });
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("a skillOverrides row an earlier build recorded as one key is split: its names still propagate and restore", async () => {
    const crypto = await import("node:crypto");
    const hashOf = (sortedJson: string) => crypto.createHash("sha256").update(sortedJson).digest("hex");
    const wholeRow = { scope: "key" as const, path: "settings.json", key: "skillOverrides", srcMtimeMs: null, srcSize: null, updatedAt: 1 };
    const p = await provs();
    const backups = await import("./harness-mirror-backup.ts");

    // That row says nothing of a name the first account does not have: the account may have switched that skill itself. It stays,
    // as its own; the names the first account has are owned from here on, and go once they go there.
    const one = await claudePair("skills-legacy-added");
    write(path.join(one.primary, "settings.json"), JSON.stringify({ skillOverrides: { keep: "off" } }));
    write(path.join(one.backup, "settings.json"), JSON.stringify({ skillOverrides: { back: "off", keep: "off" } }));
    await p.upsert({ ...wholeRow, harnessId: one.b, stackId: one.stack.id, valueHash: hashOf('{"back":"off","keep":"off"}'), preexisted: false, backupRef: null });
    expect((await planOf(one.a, one.b)).keys).toEqual([]);
    expect((await p.listForPath(one.b, "settings.json")).map((r) => r.key)).toEqual(["skillOverrides"]);
    await mirror.mirrorStack(one.stack, {});
    expect(readJson(one.backup, "settings.json").skillOverrides).toEqual({ back: "off", keep: "off" });
    expect((await p.listForPath(one.b, "settings.json")).map((r) => r.key)).toEqual(["skillOverrides.keep"]);
    write(path.join(one.primary, "settings.json"), JSON.stringify({ skillOverrides: {} }));
    await mirror.mirrorStack(one.stack, {});
    expect(readJson(one.backup, "settings.json").skillOverrides).toEqual({ back: "off" });

    // The account had switches of its own: they survive, and Restore brings
    // back the one that was overwritten.
    const two = await claudePair("skills-legacy-own");
    write(path.join(two.primary, "settings.json"), JSON.stringify({ skillOverrides: { shared: "off" } }));
    write(path.join(two.backup, "settings.json"), JSON.stringify({ skillOverrides: { gone: "off", own: "off", shared: "off" } }));
    const ref = await backups.writeKeyBackups(two.b, "settings.json", { skillOverrides: { own: "off", shared: "name-only" } });
    await p.upsert({ ...wholeRow, harnessId: two.b, stackId: two.stack.id, valueHash: hashOf('{"gone":"off","own":"off","shared":"off"}'), preexisted: true, backupRef: ref });
    await mirror.mirrorStack(two.stack, {});
    expect(readJson(two.backup, "settings.json").skillOverrides).toEqual({ gone: "off", own: "off", shared: "off" });
    await mirror.restoreMirror(two.b);
    expect(readJson(two.backup, "settings.json").skillOverrides).toEqual({ gone: "off", own: "off", shared: "name-only" });

    // Restored straight after the update, before any mirror split the row: what the first account has goes.
    const three = await claudePair("skills-legacy-restore");
    write(path.join(three.primary, "settings.json"), JSON.stringify({ skillOverrides: { back: "off" } }));
    write(path.join(three.backup, "settings.json"), JSON.stringify({ model: "opus", skillOverrides: { back: "off" } }));
    await p.upsert({ ...wholeRow, harnessId: three.b, stackId: three.stack.id, valueHash: hashOf('{"back":"off"}'), preexisted: false, backupRef: null });
    expect((await mirror.restoreMirror(three.b)).removed).toEqual(["settings.json:skillOverrides"]);
    expect(readJson(three.backup, "settings.json")).toEqual({ model: "opus" });
    const four = await claudePair("skills-legacy-restore-own");
    write(path.join(four.primary, "settings.json"), JSON.stringify({ skillOverrides: { back: "off" } }));
    write(path.join(four.backup, "settings.json"), JSON.stringify({ skillOverrides: { back: "off", own: "off" } }));
    await p.upsert({ ...wholeRow, harnessId: four.b, stackId: four.stack.id, valueHash: hashOf('{"back":"off","own":"off"}'), preexisted: false, backupRef: null });
    await mirror.restoreMirror(four.b);
    expect(readJson(four.backup, "settings.json")).toEqual({ skillOverrides: { own: "off" } });

    // Changed by the account since the original was saved: it stays, with the original kept for Restore.
    const five = await claudePair("skills-legacy-changed");
    write(path.join(five.primary, "settings.json"), JSON.stringify({ skillOverrides: {} }));
    write(path.join(five.backup, "settings.json"), JSON.stringify({ skillOverrides: { own: "off" } }));
    const saved = await backups.writeKeyBackups(five.b, "settings.json", { skillOverrides: { own: "name-only" } });
    await p.upsert({ ...wholeRow, harnessId: five.b, stackId: five.stack.id, valueHash: hashOf('{"own":"off"}'), preexisted: true, backupRef: saved });
    for (let i = 0; i < 2; i++) expect((await mirror.mirrorStack(five.stack, {})).warnings).toEqual([]);
    expect(readJson(five.backup, "settings.json").skillOverrides).toEqual({ own: "off" });
    expect((await backups.readKeyBackups(five.b, "settings.json"))["skillOverrides.own"]).toBe("name-only");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("on/off lists merge per entry: added, removed only when the mirror added it, backup-only and other fields kept", async () => {
    const { primary, backup, a, b, stack } = await claudePair("toggle-entries");
    setToggles(primary, { disabledMcpServers: ["shared", "plugin:p:srv", "claude.ai Notes"], enabledMcpServers: ["builtin"] }, {
      enabledMcpjsonServers: ["approved"], hasTrustDialogAccepted: true,
    });
    setToggles(backup, { disabledMcpServers: ["mine", "shared"] }, { history: ["h"] });

    const plan = await planOf(a, b);
    expect(plan.keys).toEqual([
      { file: ".claude.json", key: keyOf("disabledMcpServers", "plugin:p:srv"), action: "add" },
      { file: ".claude.json", key: keyOf("disabledMcpServers", "claude.ai Notes"), action: "add" },
      { file: ".claude.json", key: keyOf("enabledMcpServers", "builtin"), action: "add" },
    ]);
    expect(plan.overwrites).toBe(false);

    await mirror.mirrorStack(stack, {});
    expect(readJson(backup, ".claude.json").projects[repo]).toEqual({
      history: ["h"],
      disabledMcpServers: ["mine", "shared", "plugin:p:srv", "claude.ai Notes"],
      enabledMcpServers: ["builtin"],
    });
    const p = await provs();
    expect((await p.listForPath(b, ".claude.json")).filter((r) => r.scope === "key").map((r) => r.key).sort()).toEqual([
      keyOf("disabledMcpServers", "claude.ai Notes"), keyOf("disabledMcpServers", "plugin:p:srv"), keyOf("disabledMcpServers", "shared"), keyOf("enabledMcpServers", "builtin"),
    ]);

    // Nothing to do: nothing planned, nothing rewritten.
    const before = readFileSync(path.join(backup, ".claude.json"), "utf8");
    expect((await mirror.mirrorStack(stack, {})).copied).toEqual([]);
    expect(readFileSync(path.join(backup, ".claude.json"), "utf8")).toBe(before);

    // `shared` was the backup's own too, so it stays; the mirror's own two go.
    setToggles(primary, { disabledMcpServers: ["plugin:p:srv"], enabledMcpServers: [] });
    expect((await planOf(a, b)).keys.map((k) => `${k.action} ${k.key}`)).toEqual([
      `remove ${keyOf("disabledMcpServers", "claude.ai Notes")}`, `remove ${keyOf("enabledMcpServers", "builtin")}`,
    ]);
    await mirror.mirrorStack(stack, {});
    expect(toggles(backup)).toMatchObject({ disabledMcpServers: ["mine", "shared", "plugin:p:srv"], enabledMcpServers: [] });

    const restored = await mirror.restoreMirror(b);
    expect(restored.removed).toEqual([`.claude.json:${keyOf("disabledMcpServers", "plugin:p:srv")}`]);
    expect(toggles(backup)).toMatchObject({ disabledMcpServers: ["mine", "shared"] });
    expect(await p.list(b)).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a server moved from disabled to enabled on the primary leaves the backup's disabled list (mirror-added name)", async () => {
    const { primary, backup, b, stack } = await claudePair("toggle-move", "safe");
    setToggles(primary, { disabledMcpServers: ["srv"] });
    await mirror.mirrorStack(stack, {});
    expect(toggles(backup)).toEqual({ disabledMcpServers: ["srv"] });
    setToggles(primary, { disabledMcpServers: [], enabledMcpServers: ["srv"] });
    await mirror.mirrorStack(stack, {});
    expect(toggles(backup)).toEqual({ disabledMcpServers: [], enabledMcpServers: ["srv"] });
    const p = await provs();
    expect(await p.get(b, ".claude.json", keyOf("disabledMcpServers", "srv"))).toBeNull();
    // And back again.
    setToggles(primary, { disabledMcpServers: ["srv"], enabledMcpServers: [] });
    await mirror.mirrorStack(stack, {});
    expect(toggles(backup)).toEqual({ disabledMcpServers: ["srv"], enabledMcpServers: [] });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the backup's own disabled entry yields to a primary that has the server enabled, is saved, and Restore puts it back", async () => {
    const { primary, backup, a, b, stack } = await claudePair("toggle-conflict");
    setToggles(primary, { enabledMcpServers: ["srv"] });
    setToggles(backup, { disabledMcpServers: ["srv", "mine"] });
    const key = keyOf("disabledMcpServers", "srv");
    const plan = await planOf(a, b);
    expect(plan.keys).toContainEqual({ file: ".claude.json", key, action: "remove" });
    expect(plan.backups).toEqual([`.claude.json:${key}`]);
    expect(plan.overwrites).toBe(true);

    await mirror.mirrorStack(stack, {});
    expect(toggles(backup)).toEqual({ disabledMcpServers: ["mine"], enabledMcpServers: ["srv"] });
    // A second run changes nothing and keeps the way back.
    await mirror.mirrorStack(stack, {});
    expect((await planOf(a, b)).keys).toEqual([]);

    const restored = await mirror.restoreMirror(b);
    expect(restored.restored).toEqual([`.claude.json:${key}`]);
    expect(restored.removed).toEqual([`.claude.json:${keyOf("enabledMcpServers", "srv")}`]);
    expect(restored.warnings).toEqual([]);
    expect(toggles(backup)).toEqual({ disabledMcpServers: ["mine", "srv"], enabledMcpServers: [] });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Restore never leaves a server in both lists after the account switched it itself", async () => {
    // It has the other switch of its own too: that choice stays, the original is not put back.
    const one = await claudePair("toggle-restore-other");
    setToggles(one.primary, { enabledMcpServers: ["srv"] });
    setToggles(one.backup, { disabledMcpServers: ["srv"], enabledMcpServers: ["srv"] });
    await mirror.mirrorStack(one.stack, {});
    const kept = await mirror.restoreMirror(one.b);
    expect(kept.kept).toEqual([`.claude.json:${keyOf("disabledMcpServers", "srv")}`]);
    expect(kept.warnings.some((w) => w.includes("switched the server the other way"))).toBe(true);
    expect(toggles(one.backup)).toEqual({ disabledMcpServers: [], enabledMcpServers: ["srv"] });

    // Switched back to the original: nothing left to do, nothing to report.
    const two = await claudePair("toggle-restore-same");
    setToggles(two.primary, { enabledMcpServers: ["srv"] });
    setToggles(two.backup, { disabledMcpServers: ["srv"] });
    await mirror.mirrorStack(two.stack, {});
    setToggles(two.backup, { disabledMcpServers: ["srv"], enabledMcpServers: [] });
    const done = await mirror.restoreMirror(two.b);
    expect(done.kept).toEqual([]);
    expect(done.warnings).toEqual([]);
    expect(toggles(two.backup)).toEqual({ disabledMcpServers: ["srv"], enabledMcpServers: [] });
    expect(await (await provs()).list(two.b)).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a switch the primary contradicted comes back once it says neither, also runs later, and not over the account's own other switch", async () => {
    const pair = await claudePair("toggle-back");
    setToggles(pair.primary, { enabledMcpServers: ["srv", "other"] });
    setToggles(pair.backup, { disabledMcpServers: ["srv", "other"] });
    await mirror.mirrorStack(pair.stack, {});
    await mirror.mirrorStack(pair.stack, {});
    expect(toggles(pair.backup)).toEqual({ disabledMcpServers: [], enabledMcpServers: ["srv", "other"] });
    // The account takes "other" for its own by changing the mirror's record of it away.
    await (await provs()).remove(pair.b, ".claude.json", keyOf("enabledMcpServers", "other"));
    setToggles(pair.primary, {});
    await mirror.mirrorStack(pair.stack, {});
    expect(toggles(pair.backup)).toEqual({ disabledMcpServers: ["srv"], enabledMcpServers: ["other"] });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a switch made on a backup and claimed for the mirror follows the primary; an unclaimed one is the account's own", async () => {
    const p = await provs();
    const key = keyOf("disabledMcpServers", "srv");
    for (const claimed of [true, false]) {
      const { primary, backup, b, stack } = await claudePair(`claim-${claimed}`);
      setToggles(primary, {});
      await mirror.mirrorStack(stack, {});
      // Off in a session on the backup, and the same switch on the primary.
      setToggles(backup, { disabledMcpServers: ["mine", "srv"] });
      setToggles(primary, { disabledMcpServers: ["srv"] });
      const text = readFileSync(path.join(backup, ".claude.json"), "utf8");
      if (claimed) await mirror.claimServerSwitch(b, repo, "srv", false);
      expect(readFileSync(path.join(backup, ".claude.json"), "utf8")).toBe(text);
      await mirror.mirrorStack(stack, {});
      expect((await p.get(b, ".claude.json", key))?.preexisted).toBe(!claimed);
      expect(await p.get(b, ".claude.json", keyOf("disabledMcpServers", "mine"))).toBeNull();
      // On again from the primary.
      setToggles(primary, { disabledMcpServers: [] });
      await mirror.mirrorStack(stack, {});
      expect(toggles(backup).disabledMcpServers).toEqual(claimed ? ["mine"] : ["mine", "srv"]);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a claim replaces a preexisted row, and Restore then removes the entry", async () => {
    const { primary, backup, a, b, stack } = await claudePair("claim-restore");
    const p = await provs();
    const key = keyOf("disabledMcpServers", "srv");
    setToggles(primary, { enabledMcpServers: ["srv"] });
    setToggles(backup, { disabledMcpServers: ["srv"] });
    await mirror.mirrorStack(stack, {});
    expect((await p.get(b, ".claude.json", key))?.preexisted).toBe(true);
    for (const root of [backup, primary]) setToggles(root, { disabledMcpServers: ["srv"], enabledMcpServers: [] });
    await mirror.claimServerSwitch(b, repo, "srv", false);
    expect(await p.get(b, ".claude.json", key)).toMatchObject({ preexisted: false, backupRef: null, stackId: stack.id });
    const { readKeyBackups } = await import("./harness-mirror-backup.ts");
    expect(await readKeyBackups(b, ".claude.json")).toEqual({});
    await mirror.mirrorStack(stack, {});
    const restored = await mirror.restoreMirror(b);
    expect(restored.removed).toEqual([`.claude.json:${key}`]);
    expect(restored.warnings).toEqual([]);
    expect(toggles(backup)).toEqual({ disabledMcpServers: [], enabledMcpServers: [] });

    // Nothing to claim: the primary, an unstacked account, another repository
    // or server, and an entry that is not there.
    const lone = alias(unique("claim-lone"), mkdtempSync(path.join(ROOT, "agetor-claim-lone-")));
    setToggles(dbm.harnesses.get(lone)!.home!, { disabledMcpServers: ["srv"] });
    setToggles(backup, { disabledMcpServers: ["srv"] });
    await mirror.claimServerSwitch(a, repo, "srv", false);
    await mirror.claimServerSwitch(lone, repo, "srv", false);
    await mirror.claimServerSwitch(b, "/work/other", "srv", false);
    await mirror.claimServerSwitch(b, repo, "missing", false);
    for (const id of [a, lone, b]) expect(await p.list(id)).toEqual([]);
    await mirror.claimServerSwitch(b, repo, "srv", false);
    expect((await p.list(b)).map((r) => r.key)).toEqual([key]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("withAccountConfigLock is the chain the mirror and Restore run on", async () => {
    const { primary, backup, b, stack } = await claudePair("account-lock");
    const other = await claudePair("account-lock-other");
    write(path.join(primary, "settings.json"), JSON.stringify({ skillOverrides: { one: "off" } }));
    write(path.join(other.primary, "settings.json"), JSON.stringify({ skillOverrides: { two: "off" } }));
    const order: string[] = [];
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const locked = mirror.withAccountConfigLock(b, async () => {
      await released;
      order.push("lock");
      return 7;
    });
    const mirrored = mirror.mirrorStack(stack, {}).then(() => order.push("mirror"));
    const restored = mirror.restoreMirror(b).then(() => order.push("restore"));
    // Another account is not held up: its whole mirror is the sign that this
    // one had its chance to run.
    await mirror.mirrorStack(other.stack, {});
    expect(existsSync(path.join(other.backup, "settings.json"))).toBe(true);
    expect(order).toEqual([]);
    expect(existsSync(path.join(backup, "settings.json"))).toBe(false);
    release();
    expect(await locked).toBe(7);
    await Promise.all([mirrored, restored]);
    expect(order[0]).toBe("lock");
    expect([...order].sort()).toEqual(["lock", "mirror", "restore"]);

    // The other way round: the lock waits for a mirror in the middle of its run.
    write(path.join(primary, "settings.json"), JSON.stringify({ skillOverrides: { three: "off" } }));
    const hold = mirror.holdMirrorForTests(b, "after-copy");
    const running = mirror.mirrorStack(stack, {});
    await hold.reached;
    let seen: unknown;
    const after = mirror.withAccountConfigLock(b, async () => { seen = readJson(backup, "settings.json").skillOverrides; });
    await mirror.mirrorStack(other.stack, {});
    expect(seen).toBeUndefined();
    hold.release();
    await Promise.all([running, after]);
    expect(seen).toMatchObject({ three: "off" });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("S19: only the switch that was made is claimed; the account's own opposite one stays its own", async () => {
    const { primary, backup, b, stack } = await claudePair("claim-opposite");
    const p = await provs();
    setToggles(primary, {});
    // Agetor switched it off in a session on the backup; before the claim the account switched it on again itself.
    setToggles(backup, { enabledMcpServers: ["srv"] });
    await mirror.claimServerSwitch(b, repo, "srv", false);
    expect(await p.list(b)).toEqual([]);
    await mirror.claimServerSwitch(b, repo, "srv", true);
    expect((await p.list(b)).map((r) => r.key)).toEqual([keyOf("enabledMcpServers", "srv")]);
    await mirror.mirrorStack(stack, {});
    expect(toggles(backup).enabledMcpServers).toEqual([]);
  });

  /** Runs one piece of work under `first`'s lock and says whether one asked for under `second`'s waited for it. */
  async function waits(first: string, second: string): Promise<boolean> {
    const bystander = await claudePair("shared-folder-bystander");
    const free = Promise.withResolvers<void>();
    const inside = Promise.withResolvers<void>();
    let ran = false;
    const one = mirror.withAccountConfigLock(first, async () => {
      inside.resolve();
      await free.promise;
    });
    await inside.promise;
    const two = mirror.withAccountConfigLock(second, async () => void (ran = true));
    // A whole mirror of other accounts: the second one had its chance to run.
    await mirror.mirrorStack(bystander.stack, {});
    const waited = !ran;
    free.resolve();
    await Promise.all([one, two]);
    expect(ran).toBe(true);
    return waited;
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("S20: two accounts that keep their files in one folder wait for each other, however it is spelled", async () => {
    const folder = mkdtempSync(path.join(ROOT, "agetor-shared-folder-"));
    const link = path.join(mkdtempSync(path.join(ROOT, "agetor-shared-link-")), "link");
    symlinkSync(folder, link);
    const insert = (name: string, kind: "claude-code" | "codex", dir: string, by: "home" | "env") => {
      const id = unique(name);
      const env = by === "env" ? { [kind === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"]: dir } : {};
      dbm.harnesses.insert({ id, kind, label: id, home: by === "home" ? dir : null, env } as never);
      return id;
    };
    const one = insert("shared-one", "claude-code", folder, "env");
    const linked = insert("shared-linked", "claude-code", link, "home");
    const elsewhere = insert("shared-not", "claude-code", mkdtempSync(path.join(ROOT, "agetor-not-shared-")), "home");
    expect(await waits(one, linked)).toBe(true);
    expect(await waits(linked, one)).toBe(true);
    expect(await waits(one, elsewhere)).toBe(false);
    expect(await waits(insert("shared-cx-a", "codex", folder, "env"), insert("shared-cx-b", "codex", link, "env"))).toBe(true);
    // An account nobody knows has its own queue still.
    expect(await waits("no-such-account", "no-such-account")).toBe(true);
    expect(await waits("no-such-account", "another-one")).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("S20: a stack whose first account and backup share a folder is saved, swapped and restored without waiting for itself", async () => {
    const folder = mkdtempSync(path.join(ROOT, "agetor-shared-stack-"));
    const own = mkdtempSync(path.join(ROOT, "agetor-shared-stack-own-"));
    const ids = [alias(unique("shared-stack-a"), folder), alias(unique("shared-stack-b"), mkdtempSync(path.join(ROOT, "agetor-shared-stack-was-"))), alias(unique("shared-stack-c"), own)];
    const stack = await stacks.harnessStacks.create({ label: "shared-stack", kind: "claude-code", members: ids, mirrorMode: "full" });
    // A stack is never made of two accounts on one folder; an account's folder can be changed afterwards.
    dbm.harnesses.update(ids[1]!, { home: folder });
    await mirror.withAccountConfigLock(ids[0]!, async () => { write(path.join(folder, "settings.json"), JSON.stringify({ env: { X: "2" } })); });
    await Promise.all([mirror.mirrorStack(stack, {}), mirror.mirrorForSwap(stack, ids[1]!), mirror.restoreMirror(ids[1]!), mirror.previewMirror({ kind: "claude-code", members: ids, mirrorMode: "full" })]);
    expect(readJson(own, "settings.json").env).toEqual({ X: "2" });
    expect(readJson(folder, "settings.json").env).toEqual({ X: "2" });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("S20: work for one account runs in the order it was asked for", async () => {
    const { a } = await claudePair("lock-order");
    const order: number[] = [];
    await Promise.all([0, 1, 2, 3, 4].map((i) => mirror.withAccountConfigLock(a, async () => void order.push(i))));
    expect(order).toEqual([0, 1, 2, 3, 4]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a change under the primary's lock followed by a mirror reaches the backup, and a failed change frees the lock", async () => {
    const { primary, backup, a, stack } = await claudePair("account-lock-then-mirror");
    await expect(mirror.withAccountConfigLock(a, async () => { throw new Error("claude refused"); })).rejects.toThrow("claude refused");
    await mirror.withAccountConfigLock(a, async () => { setToggles(primary, { disabledMcpServers: ["srv"] }); });
    await mirror.mirrorStack(stack, {});
    expect(toggles(backup)).toEqual({ disabledMcpServers: ["srv"] });
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a copy of only what a change touched, and the gate's files (R2-M1, R2-S1)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("only settings.json: the backup's own CLAUDE.md, skills and plugin files stay as they are", async () => {
    const { primary, backup, stack } = await claudePair("only-settings");
    write(path.join(primary, "settings.json"), JSON.stringify({ permissions: { allow: ["Read"] } }));
    write(path.join(primary, "CLAUDE.md"), "stack memory\n");
    write(path.join(primary, "skills", "notes", "SKILL.md"), "stack skill");
    write(path.join(backup, "CLAUDE.md"), "own memory\n");
    write(path.join(backup, "skills", "notes", "SKILL.md"), "own skill");
    const result = await mirror.mirrorStack(stack, { only: ["settings.json"] });
    expect(rels(result)).toEqual(["settings.json"]);
    expect(JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8")).permissions).toEqual({ allow: ["Read"] });
    expect(readFileSync(path.join(backup, "CLAUDE.md"), "utf8")).toBe("own memory\n");
    expect(readFileSync(path.join(backup, "skills", "notes", "SKILL.md"), "utf8")).toBe("own skill");
    // The whole mirror still replaces them, as a stack's Save does.
    await mirror.mirrorStack(stack, {});
    expect(readFileSync(path.join(backup, "CLAUDE.md"), "utf8")).toBe("stack memory\n");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("one skill folder: that skill alone is copied, or linked, and removed with it", async () => {
    const { primary, backup, stack } = await claudePair("only-skill");
    write(path.join(primary, "skills", "notes", "SKILL.md"), "stack notes");
    write(path.join(primary, "skills", "other", "SKILL.md"), "stack other");
    write(path.join(backup, "skills", "other", "SKILL.md"), "own other");
    const shared = mkdtempSync(path.join(ROOT, "agetor-only-shared-"));
    write(path.join(shared, "linked", "SKILL.md"), "shared");
    symlinkSync(path.join(shared, "linked"), path.join(primary, "skills", "linked"));
    await mirror.mirrorStack(stack, { only: ["skills/notes", "skills/linked"] });
    expect(readFileSync(path.join(backup, "skills", "notes", "SKILL.md"), "utf8")).toBe("stack notes");
    expect(readFileSync(path.join(backup, "skills", "other", "SKILL.md"), "utf8")).toBe("own other");
    expect(readlinkSync(path.join(backup, "skills", "linked"))).toBe(realpathSync(path.join(shared, "linked")));
    // Deleted on the first account: the copy of that skill goes from the backup.
    renameSync(path.join(primary, "skills", "notes"), path.join(shared, "gone"));
    await mirror.mirrorStack(stack, { only: ["skills/notes"] });
    expect(existsSync(path.join(backup, "skills", "notes", "SKILL.md"))).toBe(false);
    expect(lstatSync(path.join(backup, "skills", "linked")).isSymbolicLink()).toBe(true);
    // A path that climbs out of its entry is never a folder of it.
    await mirror.mirrorStack(stack, { only: ["skills/../CLAUDE.md"] });
    expect(existsSync(path.join(backup, "CLAUDE.md"))).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a plugin registry is never copied without the files it points at", async () => {
    const { primary, backup, stack } = await claudePair("only-registry");
    const installPath = path.join(primary, "plugins", "cache", "m", "p", "1.0.0");
    write(path.join(installPath, "plugin.json"), "{}");
    write(path.join(primary, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "p@m": [{ scope: "user", installPath, version: "1.0.0" }] } }));
    await mirror.mirrorStack(stack, { only: ["plugins/installed_plugins.json"] });
    const copied = JSON.parse(readFileSync(path.join(backup, "plugins", "installed_plugins.json"), "utf8"));
    expect(copied.plugins["p@m"][0].installPath).toBe(path.join(backup, "plugins", "cache", "m", "p", "1.0.0"));
    expect(existsSync(path.join(backup, "plugins", "cache", "m", "p", "1.0.0", "plugin.json"))).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the gate names a backup's own registry entry, but not one that differs only in when Claude refreshed it", async () => {
    const { primary, backup, stack } = await claudePair("gate-registry");
    const known = (lastUpdated: string, repo: string) => JSON.stringify({ m: { source: { source: "github", repo }, installLocation: "/elsewhere/m", lastUpdated } });
    write(path.join(primary, "plugins", "known_marketplaces.json"), known("2026-12-01", "owner/m"));
    write(path.join(backup, "plugins", "known_marketplaces.json"), known("2026-12-15", "owner/m"));
    expect(await mirror.mirrorReplacements(stack)).toEqual([]);
    write(path.join(backup, "plugins", "known_marketplaces.json"), known("2026-12-15", "someone/else"));
    expect((await mirror.mirrorReplacements(stack)).map((r) => [r.file, r.key])).toEqual([["plugins/known_marketplaces.json", "m"]]);
    // A copy that does not bring the registry replaces nothing there.
    expect(await mirror.mirrorReplacements(stack, { only: ["settings.json"] })).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the gate names a value merged part by part only when part of the backup's own would be lost, and any other whole", async () => {
    const at = (extra: object) => ({ scope: "user", installPath: "/elsewhere/p", version: "1.0.0", lastUpdated: "2026-12-01", ...extra });
    const other = at({ scope: "project", projectPath: "/work/other" });
    const market = (extra: object) => ({ source: { source: "github", repo: "owner/m" }, installLocation: "/elsewhere/m", ...extra });
    const inSettings = (key: string) => (value: unknown) => ({ "settings.json": { [key]: value } });
    const record = (...records: object[]) => ({ "plugins/installed_plugins.json": { version: 2, plugins: { "p@m": records } } });
    const listed = (extra: object) => ({ "plugins/known_marketplaces.json": { m: market(extra) } });
    const options = inSettings("pluginConfigs");
    type Files = Record<string, object>;
    /** Every part of `part` is in `whole`, whenever Claude last refreshed it. */
    const holds = (whole: any, part: any): boolean => Array.isArray(part)
      ? part.every((x) => whole.some((y: any) => holds(y, x)))
      : typeof part === "object" ? Object.entries(part).every(([k, v]) => k === "lastUpdated" || holds(whole?.[k], v)) : whole === part;
    const table: [what: string, primary: Files, own: Files, named: string[]][] = [
      ["options of another plugin", options({ a: { options: { x: "1" } } }), options({ b: { options: { x: "2" } } }), []],
      ["another option of the same plugin", options({ a: { options: { x: "1" } } }), options({ a: { options: { y: "2" } } }), []],
      ["the same option, set otherwise", options({ a: { options: { x: "1" } } }), options({ a: { options: { x: "2" } } }), ["pluginConfigs"]],
      ["a part the first account has with the same value", options({ a: { options: { x: "1" } }, c: {} }), options({ a: { options: { x: "1" } } }), []],
      ["an empty value", options({ a: {} }), options({}), []],
      ["an object where the first account has a text", inSettings("statusLine")("text"), inSettings("statusLine")({ type: "command" }), ["statusLine"]],
      ["a list", inSettings("companyAnnouncements")(["a"]), inSettings("companyAnnouncements")(["b"]), ["companyAnnouncements"]],
      ["a single value", inSettings("model")("opus"), inSettings("model")("sonnet"), ["model"]],
      ["permissions, replaced whole", inSettings("permissions")({ allow: ["Read"] }), inSettings("permissions")({ deny: ["Edit"] }), ["permissions"]],
      ["hooks, replaced whole", inSettings("hooks")({ Stop: [] }), inSettings("hooks")({ Start: [] }), ["hooks"]],
      ["a variable of the same name", inSettings("env")({ A: "1" }), inSettings("env")({ A: "2", B: "3" }), ["env.A"]],
      ["a marketplace's declaration, replaced whole", inSettings("extraKnownMarketplaces")({ m: market({}) }), inSettings("extraKnownMarketplaces")({ m: market({ autoUpdate: true }) }), ["extraKnownMarketplaces.m"]],
      ["the install record of another repository", record(at({})), record(other), []],
      ["the same install, refreshed at another time", record(at({})), record(at({ lastUpdated: "2026-12-15" }), other), []],
      ["the same install in another version", record(at({})), record(at({ version: "2.0.0" }), other), ["plugins.p@m"]],
      ["a marketplace's record with something more", listed({}), listed({ autoUpdate: true }), []],
      ["a marketplace's record of another address", listed({}), listed({ source: { source: "github", repo: "someone/else" } }), ["m"]],
      ["a server, replaced whole", { ".claude.json": { mcpServers: { s: { command: "x" } } } }, { ".claude.json": { mcpServers: { s: { command: "x", env: { A: "1" } } } } }, ["mcpServers.s"]],
      ["a server that gets more than it had, replaced whole", { ".claude.json": { mcpServers: { s: { command: "x", env: { A: "1" } } } } }, { ".claude.json": { mcpServers: { s: { command: "x" } } } }, ["mcpServers.s"]],
    ];
    for (const [what, theirs, own, named] of table) {
      const { primary, backup, stack } = await claudePair("gate-table");
      for (const [root, files] of [[primary, theirs], [backup, own]] as const) {
        for (const [rel, doc] of Object.entries(files)) write(path.join(root, rel), JSON.stringify(doc));
      }
      expect([what, (await mirror.mirrorReplacements(stack)).map((r) => r.key)]).toEqual([what, named]);
      if (named.length > 0) continue;
      // Nothing is asked, so nothing of it may be lost.
      await mirror.mirrorStack(stack, {});
      for (const [rel, doc] of Object.entries(own)) {
        const now = JSON.parse(readFileSync(path.join(backup, rel), "utf8"));
        expect([what, holds(now, doc)]).toEqual([what, true]);
      }
      expect([what, (await mirror.mirrorReplacements(stack)).map((r) => r.key)]).toEqual([what, []]);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a whole mirror brings no switch of a plugin whose files did not come, leaves one that was there, and says which", async () => {
    const { primary, backup, b, stack } = await claudePair("withheld");
    const id = ["p@m", "q@m"];
    const installPath = (p: string) => path.join(primary, "plugins", "cache", "m", p, "1.0.0");
    for (const p of ["p", "q"]) write(path.join(installPath(p), "plugin.json"), "{}");
    write(path.join(primary, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: {
      [id[0]!]: [{ scope: "user", installPath: installPath("p"), version: "1.0.0" }],
      [id[1]!]: [{ scope: "user", installPath: installPath("q"), version: "1.0.0" }],
    } }));
    write(path.join(primary, "settings.json"), JSON.stringify({ model: "x", enabledPlugins: { [id[0]!]: true, [id[1]!]: true, "off@m": false, "tool@builtin": true } }));
    write(path.join(backup, "settings.json"), JSON.stringify({ enabledPlugins: { [id[1]!]: true } }));
    const cut = await mirror.mirrorStack(stack, { copyLimits: { "plugins/cache": { maxEntries: 1 } } });
    const switches = () => JSON.parse(readFileSync(path.join(backup, "settings.json"), "utf8"));
    expect(switches()).toEqual({ model: "x", enabledPlugins: { [id[1]!]: true, "off@m": false, "tool@builtin": true } });
    expect(cut.leftOut).toContainEqual({ harnessId: b, rel: "settings.json:enabledPlugins.p@m" });
    expect(cut.fates).toContainEqual({ harnessId: b, rel: "settings.json:enabledPlugins.p@m", fate: "absent" });
    const whole = await mirror.mirrorStack(stack, {});
    expect(switches().enabledPlugins).toEqual({ [id[0]!]: true, [id[1]!]: true, "off@m": false, "tool@builtin": true });
    expect(whole.fates).toBeUndefined();
    expect(whole.leftOut).toEqual([]);
  });

  /** A pair whose first account has plugins of marketplace `m`: `install` writes their files, records and switches, and `uninstall` their records out. */
  async function pluginPair(name: string) {
    const pair = await claudePair(name);
    const file = (root: string) => path.join(root, "plugins", "installed_plugins.json");
    const registry = (root: string) => JSON.parse(readFileSync(file(root), "utf8"));
    const settings = (root: string) => JSON.parse(readFileSync(path.join(root, "settings.json"), "utf8"));
    const folder = (root: string, p: string) => path.join(root, "plugins", "cache", "m", p, "1.0.0");
    const record = (root: string, p: string) => ({ scope: "user", installPath: folder(root, p), version: "1.0.0" });
    const installed: string[] = [];
    const save = () => write(file(pair.primary), JSON.stringify({ version: 2, plugins: Object.fromEntries(installed.map((p) => [`${p}@m`, [record(pair.primary, p)]])) }));
    const install = (...names: string[]) => {
      for (const p of names) write(path.join(folder(pair.primary, p), "plugin.json"), "{}");
      installed.push(...names);
      save();
      write(path.join(pair.primary, "settings.json"), JSON.stringify({ enabledPlugins: Object.fromEntries(installed.map((p) => [`${p}@m`, true])) }));
    };
    const uninstall = (p: string) => {
      installed.splice(installed.indexOf(p), 1);
      save();
    };
    return { ...pair, registry, settings, folder, record, install, uninstall };
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("a copy of the settings alone brings the record of a plugin they switch on, and leaves every other record for the copy that brings it", async () => {
    const p = await pluginPair("limited-records");
    p.install("a", "b", "c");
    await mirror.mirrorStack(p.stack, {});
    p.uninstall("a");
    p.install("new");
    await mirror.mirrorStack(p.stack, { only: ["settings.json"] });
    expect(p.settings(p.backup).enabledPlugins["new@m"]).toBe(true);
    expect(p.registry(p.backup).plugins["new@m"]).toEqual([p.record(p.backup, "new")]);
    expect(Object.keys(p.registry(p.backup).plugins).sort()).toEqual(["a@m", "b@m", "c@m", "new@m"]);
    // Still known as the stack's: what the first account has no more goes with the next whole copy.
    p.uninstall("b");
    await mirror.mirrorStack(p.stack, {});
    expect(Object.keys(p.registry(p.backup).plugins).sort()).toEqual(["c@m", "new@m"]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a registry made by a copy of the settings alone says its format's version", async () => {
    const p = await pluginPair("limited-version");
    p.install("a");
    await mirror.mirrorStack(p.stack, { only: ["settings.json"] });
    expect(p.registry(p.backup)).toEqual({ version: 2, plugins: { "a@m": [p.record(p.backup, "a")] } });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("one plugin's folder, copied on its own, may be as large as the whole cache may", async () => {
    const p = await pluginPair("limited-size");
    p.install("a");
    // More than any other folder may hold.
    const big = (root: string) => path.join(p.folder(root, "a"), "model.bin");
    write(big(p.primary), "");
    truncateSync(big(p.primary), 65 * 1024 * 1024);
    const done = await mirror.mirrorStack(p.stack, { only: ["settings.json"] });
    expect(done.warnings).toEqual([]);
    expect(statSync(big(p.backup)).size).toBe(65 * 1024 * 1024);
    expect(p.settings(p.backup).enabledPlugins).toEqual({ "a@m": true });
  }, 30_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("a plugin whose marketplace did not come is not switched on, though its own files did", async () => {
    const p = await pluginPair("market-missing");
    p.install("a");
    const market = (root: string) => path.join(root, "plugins", "marketplaces", "m");
    write(path.join(market(p.primary), "marketplace.json"), "{}");
    write(path.join(market(p.primary), "more.json"), "{}");
    write(path.join(p.primary, "plugins", "known_marketplaces.json"), JSON.stringify({ m: { source: { source: "github", repo: "owner/m" }, installLocation: market(p.primary) } }));
    const cut = await mirror.mirrorStack(p.stack, { copyLimits: { "plugins/marketplaces": { maxEntries: 1 } } });
    expect(p.registry(p.backup).plugins["a@m"]).toEqual([p.record(p.backup, "a")]);
    expect(p.settings(p.backup).enabledPlugins).toBeUndefined();
    expect(cut.fates).toContainEqual({ harnessId: p.b, rel: "settings.json:enabledPlugins.a@m", fate: "absent" });
    await mirror.mirrorStack(p.stack, {});
    expect(p.settings(p.backup).enabledPlugins).toEqual({ "a@m": true });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the gate after a change that switched a plugin on knows its record was there before", async () => {
    const p = await pluginPair("gate-seen");
    p.install("a");
    write(path.join(p.primary, "settings.json"), "{}");
    write(path.join(p.backup, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "a@m": [{ ...p.record(p.backup, "a"), version: "9.9.9" }] } }));
    const seen: import("./harness-mirror.ts").MirrorGateDocs = new Map();
    expect(await mirror.mirrorReplacements(p.stack, { only: ["settings.json"], seen })).toEqual([]);
    write(path.join(p.primary, "settings.json"), JSON.stringify({ enabledPlugins: { "a@m": true } }));
    // As the backup would have it, with its own paths.
    const after = await mirror.mirrorReplacements(p.stack, { only: ["settings.json"], before: seen });
    expect(after.map((r) => [r.key, r.before])).toEqual([["plugins.a@m", { value: [p.record(p.backup, "a")] }]]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the gate applies a change of .claude.json, and judges after it from the files as they were before", async () => {
    const { primary, backup, stack } = await claudePair("gate-claude-json");
    const own = { command: "own" };
    write(path.join(primary, ".claude.json"), JSON.stringify({ mcpServers: {} }));
    write(path.join(backup, ".claude.json"), JSON.stringify({ mcpServers: { files: own } }));
    // As the files are, nothing is replaced: the first account has no "files" yet.
    expect(await mirror.mirrorReplacements(stack)).toEqual([]);
    const seen: import("./harness-mirror.ts").MirrorGateDocs = new Map();
    const add = (doc: Record<string, unknown>) => ({ ...doc, mcpServers: { files: { command: "stack" } } });
    const found = await mirror.mirrorReplacements(stack, { edit: { ".claude.json": add }, seen });
    expect(found.map((r) => [r.file, r.key, r.own, r.before])).toEqual([[".claude.json", "mcpServers.files", own, null]]);
    // The change is made; judged again with the files as they were before, the first account still had none.
    write(path.join(primary, ".claude.json"), JSON.stringify(add({})));
    const after = await mirror.mirrorReplacements(stack, { before: seen });
    expect(after.map((r) => [r.key, r.before])).toEqual([["mcpServers.files", null]]);
  });
});
