import { test, expect, beforeEach, spyOn } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Top-level: db.ts captures AGETOR_DATA_DIR at first import. hook-installer
// imports db.ts indirectly via dataDir for the worktree-namespace check.
process.env.AGETOR_DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-hook-installer-"));

function makeCwd(): string {
  return mkdtempSync(path.join(tmpdir(), "agetor-hook-target-"));
}

function readSettings(cwd: string): Record<string, unknown> {
  const file = path.join(cwd, ".claude", "settings.local.json");
  return JSON.parse(readFileSync(file, "utf8"));
}

beforeEach(() => {
  // No per-test setup needed — agetor materialises no shared files any more.
});

test("ensureInstalledMerged: writes a clean settings file into an empty repo (no hook, no MCP)", async () => {
  const { ensureInstalledMerged } = await import("./hook-installer.ts");
  const cwd = makeCwd();
  const paths = await ensureInstalledMerged(cwd);
  expect(paths).not.toBeNull();

  const settings = readSettings(cwd) as { hooks?: { PreToolUse?: unknown[] }; mcpServers?: Record<string, unknown> };
  // Agetor is non-invasive: it installs no PreToolUse hook and no MCP server.
  expect(settings.hooks?.PreToolUse).toBeUndefined();
  expect(settings.mcpServers).toBeUndefined();
  // And it never writes a CLAUDE.md.
  expect(existsSync(path.join(cwd, ".claude", "CLAUDE.md"))).toBe(false);
});

test("ensureInstalledMerged: preserves a pre-existing user PreToolUse entry", async () => {
  const { ensureInstalledMerged } = await import("./hook-installer.ts");
  const cwd = makeCwd();
  const dir = path.join(cwd, ".claude");
  // The user already configured their own hook.
  const existing = {
    hooks: {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: "/usr/local/bin/user-hook.sh" }] },
      ],
    },
    permissions: { allow: ["Bash(git push *)"] },
  };
  require("node:fs").mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "settings.local.json"), JSON.stringify(existing));

  await ensureInstalledMerged(cwd);

  const settings = readSettings(cwd) as {
    hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }> };
    permissions: { allow: string[] };
  };
  // The user's own hook is preserved; agetor adds none of its own.
  expect(settings.hooks.PreToolUse.length).toBe(1);
  const userEntry = settings.hooks.PreToolUse.find((e) => e.matcher === "Bash");
  expect(userEntry?.hooks[0]?.command).toBe("/usr/local/bin/user-hook.sh");
  // Untouched siblings still there.
  expect(settings.permissions.allow).toEqual(["Bash(git push *)"]);
});

test("ensureInstalledMerged: re-merge stays clean — never installs a PreToolUse hook or MCP", async () => {
  const { ensureInstalledMerged } = await import("./hook-installer.ts");
  const cwd = makeCwd();
  await ensureInstalledMerged(cwd);
  await ensureInstalledMerged(cwd);
  await ensureInstalledMerged(cwd);

  const settings = readSettings(cwd) as { hooks?: { PreToolUse?: unknown[] }; mcpServers?: Record<string, unknown> };
  expect(settings.hooks?.PreToolUse).toBeUndefined();
  expect(settings.mcpServers).toBeUndefined();
});

test("ensureInstalledMerged: strips a stale agetor PreToolUse hook from a previous data-dir", async () => {
  const { ensureInstalledMerged } = await import("./hook-installer.ts");
  const cwd = makeCwd();
  const dir = path.join(cwd, ".claude");
  require("node:fs").mkdirSync(dir, { recursive: true });
  // Settings left behind by a previous AGETOR_DATA_DIR location.
  writeFileSync(path.join(dir, "settings.local.json"), JSON.stringify({
    hooks: {
      PreToolUse: [
        // The stale agetor entry — different path than the current install.
        { matcher: ".*", hooks: [{ type: "command", command: "/old/path/agetor-approval-hook.sh" }] },
        // A user entry that must survive.
        { matcher: "Edit", hooks: [{ type: "command", command: "/u/h.sh" }] },
      ],
    },
  }));

  await ensureInstalledMerged(cwd);

  const settings = readSettings(cwd) as {
    hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }> };
  };
  // Stale agetor entry gone, user entry preserved, and NO fresh agetor entry
  // re-added (agetor no longer installs a hook — it only strips its old ones).
  const commands = settings.hooks.PreToolUse.flatMap((e) => e.hooks.map((h) => h.command));
  expect(commands).not.toContain("/old/path/agetor-approval-hook.sh");
  expect(commands).toContain("/u/h.sh");
  expect(commands.some((c) => c.endsWith("agetor-approval-hook.sh"))).toBe(false);
});

test("ensureInstalledMerged: strips a stale `mcpServers.agetor` registration (no new one added)", async () => {
  const { ensureInstalledMerged } = await import("./hook-installer.ts");
  const cwd = makeCwd();
  const dir = path.join(cwd, ".claude");
  require("node:fs").mkdirSync(dir, { recursive: true });
  // Settings a previous agetor build wrote: the `agetor` MCP launcher plus an
  // unrelated user-installed MCP server that must survive untouched.
  writeFileSync(path.join(dir, "settings.local.json"), JSON.stringify({
    mcpServers: {
      agetor: { command: "/old/.agetor/bin/agetor-mcp.sh" },
      context7: { command: "/u/context7.sh" },
    },
  }));

  await ensureInstalledMerged(cwd);

  const settings = readSettings(cwd) as { mcpServers: Record<string, { command: string }> };
  // The stale agetor registration is gone, and none is re-added.
  expect(settings.mcpServers.agetor).toBeUndefined();
  // Every other MCP server is left exactly as it was.
  expect(settings.mcpServers.context7?.command).toBe("/u/context7.sh");
});

test("ensureInstalledMerged: drops the whole mcpServers object once the only key (agetor) is stripped", async () => {
  const { ensureInstalledMerged } = await import("./hook-installer.ts");
  const cwd = makeCwd();
  const dir = path.join(cwd, ".claude");
  require("node:fs").mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "settings.local.json"), JSON.stringify({
    mcpServers: { agetor: { command: "/old/.agetor/bin/agetor-mcp.sh" } },
  }));

  await ensureInstalledMerged(cwd);

  const settings = readSettings(cwd) as { mcpServers?: Record<string, unknown> };
  // Mirrors the empty-PreToolUse handling: drop the key, don't leave `{}`.
  expect(settings.mcpServers).toBeUndefined();
});

test("ensureInstalledMerged: refuses to overwrite malformed JSON and returns null", async () => {
  const { ensureInstalledMerged } = await import("./hook-installer.ts");
  const cwd = makeCwd();
  const dir = path.join(cwd, ".claude");
  require("node:fs").mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "settings.local.json");
  writeFileSync(file, "{ this is not json");

  const result = await ensureInstalledMerged(cwd);
  expect(result).toBeNull();
  // Original content untouched.
  expect(readFileSync(file, "utf8")).toBe("{ this is not json");
});

test("ensureInstalledMerged: refuses to overwrite a JSON array (must be an object)", async () => {
  const { ensureInstalledMerged } = await import("./hook-installer.ts");
  const cwd = makeCwd();
  const dir = path.join(cwd, ".claude");
  require("node:fs").mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "settings.local.json");
  writeFileSync(file, JSON.stringify([1, 2, 3]));

  const result = await ensureInstalledMerged(cwd);
  expect(result).toBeNull();
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([1, 2, 3]);
});

test("ensureInstalledMerged: a blank file is no settings, and with nothing to clean it is left as it is", async () => {
  const { ensureInstalledMerged } = await import("./hook-installer.ts");
  const cwd = makeCwd();
  const dir = path.join(cwd, ".claude");
  require("node:fs").mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "settings.local.json"), "   \n  ");

  const result = await ensureInstalledMerged(cwd);
  expect(result).not.toBeNull();
  expect(readFileSync(path.join(dir, "settings.local.json"), "utf8")).toBe("   \n  ");
});

test("ensureInstalledMerged: returns null when the cwd doesn't exist", async () => {
  const { ensureInstalledMerged } = await import("./hook-installer.ts");
  const missing = path.join(tmpdir(), "definitely-not-a-real-dir-" + Date.now());
  expect(existsSync(missing)).toBe(false);
  expect(await ensureInstalledMerged(missing)).toBeNull();
});

test("ensureInstalled (owned worktree): writes a clean settings file — no hook, no MCP, no CLAUDE.md", async () => {
  const { ensureInstalled } = await import("./hook-installer.ts");
  const cwd = makeCwd();
  await ensureInstalled(cwd);
  const settings = readSettings(cwd) as {
    hooks?: { PreToolUse?: Array<{ matcher: string }> };
    mcpServers?: Record<string, unknown>;
  };
  expect(settings.hooks?.PreToolUse).toBeUndefined();
  expect(settings.mcpServers).toBeUndefined();
  expect(existsSync(path.join(cwd, ".claude", "CLAUDE.md"))).toBe(false);
});

test("ensureInstalled preserves `permissions.allow` and other keys across re-spawns (regression)", async () => {
  // Repro of the bug where ensureInstalled built a fresh settings object
  // on every call, clobbering pre-existing `permissions.allow` entries
  // between the first task spawn and a re-run. Today those entries come
  // from: legacy agetor builds (saveAllowRule used to write per-cwd),
  // direct user edits, or a manual `claude` invocation inside the
  // worktree. This test simulates: (1) initial install, (2) an entry is
  // written into the same settings file, (3) re-spawn calls
  // ensureInstalled again — the entry must survive.
  const { ensureInstalled } = await import("./hook-installer.ts");
  const owned = path.join(process.env.AGETOR_DATA_DIR!, "worktrees", "regression-task");
  require("node:fs").mkdirSync(owned, { recursive: true });

  // 1. First install (fresh worktree, no settings file).
  await ensureInstalled(owned);

  // 2. Simulate a permissions.allow entry landing in the same settings
  //    file (from any of the sources noted above).
  const settingsFile = path.join(owned, ".claude", "settings.local.json");
  const after1 = JSON.parse(require("node:fs").readFileSync(settingsFile, "utf8"));
  after1.permissions = { allow: ["Bash(git status)"] };
  // Also add an unrelated user-authored top-level key — must survive too.
  after1.experimentalUserKey = { keep: true };
  require("node:fs").writeFileSync(settingsFile, JSON.stringify(after1, null, 2));

  // 3. Re-spawn: ensureInstalled runs again on the same cwd.
  await ensureInstalled(owned);

  const final = JSON.parse(require("node:fs").readFileSync(settingsFile, "utf8"));
  expect(final.permissions?.allow).toEqual(["Bash(git status)"]);
  expect(final.experimentalUserKey).toEqual({ keep: true });
  // No agetor PreToolUse hook and no MCP are installed.
  expect(final.hooks?.PreToolUse).toBeUndefined();
  expect(final.mcpServers).toBeUndefined();
});

test("ensureInstalled: strips permission entries claude's parser would reject (owned worktree self-heal)", async () => {
  const { ensureInstalled } = await import("./hook-installer.ts");
  const owned = makeCwd();
  const dir = path.join(owned, ".claude");
  require("node:fs").mkdirSync(dir, { recursive: true });
  // A settings file an older "Allow always" save poisoned: two valid rules
  // plus three claude would reject at startup (paren / newline / empty).
  writeFileSync(path.join(dir, "settings.local.json"), JSON.stringify({
    permissions: {
      allow: [
        "Bash(git status)",
        "Bash(echo $((1+1)))",
        "Bash(cat <<'EOF'\nx\nEOF)",
        "Bash()",
        "Edit(/repo/src/**)",
      ],
    },
  }));

  await ensureInstalled(owned);

  // Only what Claude itself refuses goes: parentheses inside a pattern and a here-document are rules Claude takes.
  const settings = readSettings(owned) as { permissions: { allow: string[] } };
  expect(settings.permissions.allow).toEqual(["Bash(git status)", "Bash(echo $((1+1)))", "Bash(cat <<'EOF'\nx\nEOF)", "Edit(/repo/src/**)"]);
});

test("ensureInstalledMerged / ensureInstalled resolve { settingsFile } pointing at the exact settings.local.json path", async () => {
  const { ensureInstalledMerged, ensureInstalled } = await import("./hook-installer.ts");

  const cwd1 = makeCwd();
  const r1 = await ensureInstalledMerged(cwd1);
  expect(r1).toEqual({ settingsFile: path.join(cwd1, ".claude", "settings.local.json") });

  const cwd2 = makeCwd();
  const r2 = await ensureInstalled(cwd2);
  expect(r2).toEqual({ settingsFile: path.join(cwd2, ".claude", "settings.local.json") });
});

test("ensureInstalled (owned worktree): a file that is not a JSON object is left as it is, in Agetor's worktrees too", async () => {
  const { ensureInstalled } = await import("./hook-installer.ts");
  for (const bad of ["{ this is not json", JSON.stringify([1, 2, 3]), '{"a": 1, "a": 2}']) {
    const owned = path.join(process.env.AGETOR_DATA_DIR!, "worktrees", `malformed-${Math.random().toString(36).slice(2)}`);
    const dir = path.join(owned, ".claude");
    require("node:fs").mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "settings.local.json");
    writeFileSync(file, bad);
    expect(await ensureInstalled(owned)).toBeNull();
    expect(readFileSync(file, "utf8")).toBe(bad);
  }
});

test("writeJsonAtomic leaves exactly one file behind — no leftover *.tmp.<pid>.<random> artifact after a successful install", async () => {
  const { ensureInstalled } = await import("./hook-installer.ts");
  const cwd = makeCwd();
  await ensureInstalled(cwd);
  const dir = path.join(cwd, ".claude");
  const entries: string[] = require("node:fs").readdirSync(dir);
  expect(entries).toEqual(["settings.local.json"]);
});

test("writeJsonAtomic: concurrent installs against the same file never leave it partially written, and no racer's temp file survives", async () => {
  // Each concurrent ensureInstalledMerged call reads the file, computes its
  // own merge, writes to its OWN uniquely-named temp file (pid + random
  // suffix — see writeJsonAtomic), then renames onto the shared target.
  // POSIX rename is atomic, so however the five calls interleave, the final
  // file must always be exactly one complete writer's output — never a torn
  // read of two writes at once, and never left as a stray tempfile.
  const { ensureInstalledMerged } = await import("./hook-installer.ts");
  const cwd = makeCwd();
  const dir = path.join(cwd, ".claude");
  require("node:fs").mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "settings.local.json");
  // Give every racer something non-trivial to preserve, so a torn write
  // would be obviously wrong rather than accidentally matching `{}`.
  writeFileSync(file, JSON.stringify({ permissions: { allow: ["Bash(git status)"] } }));

  const results = await Promise.all(
    Array.from({ length: 5 }, () => ensureInstalledMerged(cwd)),
  );
  expect(results.every((r) => r !== null)).toBe(true);

  const raw = readFileSync(file, "utf8");
  expect(() => JSON.parse(raw)).not.toThrow(); // never truncated/interleaved
  const final = JSON.parse(raw) as { permissions: { allow: string[] } };
  expect(final.permissions.allow).toEqual(["Bash(git status)"]);

  const entries: string[] = require("node:fs").readdirSync(dir);
  expect(entries).toEqual(["settings.local.json"]); // every racer's tempfile was renamed away, none abandoned
});

test("ensureInstalledMerged: does NOT strip a user repo's own permission entries", async () => {
  // The user's source repo (isolation=none) — we strip our stale entries but
  // must never silently delete the user's version-controlled rules, even ones
  // claude would itself reject. claude's own startup dialog surfaces those.
  const { ensureInstalledMerged } = await import("./hook-installer.ts");
  const cwd = makeCwd();
  const dir = path.join(cwd, ".claude");
  require("node:fs").mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "settings.local.json"), JSON.stringify({
    permissions: { allow: ["Bash(git status)", "Bash(echo $((1+1)))"] },
  }));

  await ensureInstalledMerged(cwd);

  const settings = readSettings(cwd) as { permissions: { allow: string[] } };
  expect(settings.permissions.allow).toEqual(["Bash(git status)", "Bash(echo $((1+1)))"]);
});

// S43: `repairClaudeSettings` is what a Claude launch calls (claude-sdk-driver.ts `spawnClaudeSdk`).
test("repairClaudeSettings: a folder with no settings file gets none, and a clean file is not rewritten", async () => {
  const { repairClaudeSettings } = await import("./hook-installer.ts");
  const cwd = makeCwd();
  expect(await repairClaudeSettings(cwd)).not.toBeNull();
  expect(existsSync(path.join(cwd, ".claude"))).toBe(false);

  const dir = path.join(cwd, ".claude");
  require("node:fs").mkdirSync(dir, { recursive: true });
  const raw = '{"permissions":{"allow":["Bash(git status)"]},\n   "model":"x"}'; // not the formatting JSON.stringify writes
  writeFileSync(path.join(dir, "settings.local.json"), raw);
  await repairClaudeSettings(cwd);
  expect(readFileSync(path.join(dir, "settings.local.json"), "utf8")).toBe(raw);
});

test("repairClaudeSettings: strips a stale hook and a stale mcpServers.agetor from the user's repository, and keeps its permission rules", async () => {
  const { repairClaudeSettings } = await import("./hook-installer.ts");
  const cwd = makeCwd();
  const dir = path.join(cwd, ".claude");
  require("node:fs").mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "settings.local.json"), JSON.stringify({
    permissions: { allow: ["Bash()", "Bash(git status)"] },
    hooks: { PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "/old/agetor-approval-hook.sh" }] }] },
    mcpServers: { agetor: { command: "/old" } },
  }));
  await repairClaudeSettings(cwd);
  // A user's repository keeps its own rules, even a bad one: only Agetor's leftovers go.
  expect(readSettings(cwd)).toEqual({ permissions: { allow: ["Bash()", "Bash(git status)"] } });
});

test("repairClaudeSettings: inside Agetor's own worktrees it also drops the permission rules Claude would reject", async () => {
  const { repairClaudeSettings } = await import("./hook-installer.ts");
  // `bun test` runs every file in one process: the data folder is the one db-path settled on, not necessarily this file's env value.
  const { dataDir } = await import("./db-path.ts");
  const owned = path.join(dataDir, "worktrees", `t-${Date.now()}`);
  const dir = path.join(owned, ".claude");
  require("node:fs").mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "settings.local.json"), JSON.stringify({ permissions: { allow: ["Bash()", "Bash(git status)"] } }));
  await repairClaudeSettings(owned);
  expect(readSettings(owned)).toEqual({ permissions: { allow: ["Bash(git status)"] } });
});

test("repairClaudeSettings: a malformed file in the user's repository is left as it is, and nothing throws", async () => {
  const { repairClaudeSettings } = await import("./hook-installer.ts");
  const cwd = makeCwd();
  const dir = path.join(cwd, ".claude");
  require("node:fs").mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "settings.local.json"), "{ not json");
  expect(await repairClaudeSettings(cwd)).toBeNull();
  expect(readFileSync(path.join(dir, "settings.local.json"), "utf8")).toBe("{ not json");
  expect(await repairClaudeSettings(path.join(cwd, "missing"))).toBeNull();
});

// The extensions manager edits the same file (claude-ext/settings-edit.ts): a launch never reads it, or writes it, in the middle of an edit.
test.skipIf(process.platform === "win32")("repairClaudeSettings: waits for an edit of the same file, however the folder is spelled", async () => {
  const { repairClaudeSettings } = await import("./hook-installer.ts");
  const { withSettingsPathLock } = await import("./claude-ext/settings-files.ts");
  const stale = { mcpServers: { agetor: { command: "/old" } } };
  const seeded = () => {
    const cwd = makeCwd();
    require("node:fs").mkdirSync(path.join(cwd, ".claude"), { recursive: true });
    writeFileSync(path.join(cwd, ".claude", "settings.local.json"), JSON.stringify(stale));
    return cwd;
  };
  const cwd = seeded();
  const other = seeded();
  const alias = `${cwd}-alias`;
  symlinkSync(cwd, alias);
  const file = path.join(cwd, ".claude", "settings.local.json");

  let release!: () => void;
  let entered!: () => void;
  const inside = new Promise<void>((r) => { entered = r; });
  const gate = new Promise<void>((r) => { release = r; });
  const edit = withSettingsPathLock(file, async () => {
    entered();
    await gate;
    writeFileSync(file, JSON.stringify({ ...stale, permissions: { allow: ["Read"] } }));
  });
  await inside;
  const launch = repairClaudeSettings(alias);
  // A launch in another folder is not held up, and is done: this one would have been too.
  await repairClaudeSettings(other);
  expect(readSettings(other)).toEqual({});
  expect(readSettings(cwd)).toEqual(stale);
  release();
  await Promise.all([edit, launch]);
  // What the edit wrote is still there, and was cleaned.
  expect(readSettings(cwd)).toEqual({ permissions: { allow: ["Read"] } });
});

test("repairClaudeSettings: the clean-up in Agetor's own worktrees keeps rules that name an MCP server", async () => {
  const { repairClaudeSettings } = await import("./hook-installer.ts");
  const { dataDir } = await import("./db-path.ts");
  const owned = path.join(dataDir, "worktrees", `t-mcp-${Date.now()}`);
  require("node:fs").mkdirSync(path.join(owned, ".claude"), { recursive: true });
  // Claude takes a server name with a space as it is written (src/shared/claude-permissions.ts).
  const kept = ["mcp__my-server", "mcp__my-server__get", "mcp__github__*", "Bash(git status)", "mcp__my server"];
  writeFileSync(path.join(owned, ".claude", "settings.local.json"), JSON.stringify({ permissions: { allow: ["Bash()", ...kept] } }));
  await repairClaudeSettings(owned);
  expect(readSettings(owned)).toEqual({ permissions: { allow: kept } });
});

test("repairClaudeSettings: a file that starts with a byte order mark is cleaned, never replaced, and keeps the mark and its layout", async () => {
  const { repairClaudeSettings } = await import("./hook-installer.ts");
  const { dataDir } = await import("./db-path.ts");
  const owned = path.join(dataDir, "worktrees", `t-bom-${Date.now()}`);
  const file = path.join(owned, ".claude", "settings.local.json");
  require("node:fs").mkdirSync(path.dirname(file), { recursive: true });
  const body = { permissions: { allow: ["Read"] }, mcpServers: { agetor: { command: "/old" }, mine: { command: "x" } } };
  writeFileSync(file, `\uFEFF${JSON.stringify(body, null, 4)}\n`);
  expect(await repairClaudeSettings(owned)).not.toBeNull();
  expect(readFileSync(file, "utf8")).toBe(`\uFEFF${JSON.stringify({ permissions: { allow: ["Read"] }, mcpServers: { mine: { command: "x" } } }, null, 4)}\n`);
  // Nothing left to clean: not even rewritten.
  const clean = `\uFEFF{"permissions": {"allow": ["Read"]}}`;
  writeFileSync(file, clean);
  await repairClaudeSettings(owned);
  expect(readFileSync(file, "utf8")).toBe(clean);
});

test("repairClaudeSettings: the user's hook in the same group as an old Agetor hook stays", async () => {
  const { repairClaudeSettings } = await import("./hook-installer.ts");
  const cwd = makeCwd();
  require("node:fs").mkdirSync(path.join(cwd, ".claude"), { recursive: true });
  const mine = { type: "command", command: "/usr/local/bin/mine.sh" };
  writeFileSync(path.join(cwd, ".claude", "settings.local.json"), JSON.stringify({
    hooks: {
      PreToolUse: [
        { matcher: ".*", hooks: [{ type: "command", command: "/old/agetor-approval-hook.sh" }, mine] },
        { matcher: "Bash", hooks: [{ type: "command", command: "/older/agetor-approval-hook.sh" }] },
      ],
    },
  }));
  await repairClaudeSettings(cwd);
  expect(readSettings(cwd)).toEqual({ hooks: { PreToolUse: [{ matcher: ".*", hooks: [mine] }] } });
});

test("repairClaudeSettings: a file with nothing of Agetor's in it is never written, whatever odd shapes it holds", async () => {
  const { repairClaudeSettings } = await import("./hook-installer.ts");
  const { dataDir } = await import("./db-path.ts");
  for (const cwd of [makeCwd(), path.join(dataDir, "worktrees", `t-same-${Date.now()}`)]) {
    const file = path.join(cwd, ".claude", "settings.local.json");
    require("node:fs").mkdirSync(path.dirname(file), { recursive: true });
    const odd = '{"hooks": {}, "mcpServers": {}, "permissions": {"allow": []},\n "other": {"PreToolUse": []}}';
    writeFileSync(file, odd);
    const before = require("node:fs").statSync(file).mtimeMs;
    await Bun.sleep(5);
    expect(await repairClaudeSettings(cwd)).not.toBeNull();
    expect(readFileSync(file, "utf8")).toBe(odd);
    expect(require("node:fs").statSync(file).mtimeMs).toBe(before);
  }
});

test.skipIf(process.platform === "win32")("repairClaudeSettings: a linked .claude or a linked file is left alone, and nothing behind the link changes", async () => {
  const { repairClaudeSettings } = await import("./hook-installer.ts");
  const stale = JSON.stringify({ mcpServers: { agetor: { command: "/old" } } });
  const elsewhere = makeCwd();
  writeFileSync(path.join(elsewhere, "settings.local.json"), stale);
  const linkedDir = makeCwd();
  symlinkSync(elsewhere, path.join(linkedDir, ".claude"));
  const linkedFile = makeCwd();
  require("node:fs").mkdirSync(path.join(linkedFile, ".claude"));
  symlinkSync(path.join(elsewhere, "settings.local.json"), path.join(linkedFile, ".claude", "settings.local.json"));
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const cwd of [linkedDir, linkedFile]) expect(await repairClaudeSettings(cwd)).toBeNull();
  } finally {
    errors.mockRestore();
  }
  expect(readFileSync(path.join(elsewhere, "settings.local.json"), "utf8")).toBe(stale);
});

test.skipIf(process.platform === "win32")("repairClaudeSettings: a clean-up after an edit of the manager makes its Undo refuse, and leaves the cleaned file", async () => {
  const { repairClaudeSettings } = await import("./hook-installer.ts");
  const { makeSettingsEdit } = await import("./claude-ext/settings-edit.ts");
  const cwd = makeCwd();
  const file = path.join(cwd, ".claude", "settings.local.json");
  require("node:fs").mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ mcpServers: { agetor: { command: "/old" } } }, null, 2));
  const never = () => Promise.reject(new Error("no account here"));
  const edit = makeSettingsEdit({
    accountWrite: Object.assign(never, { check: never, withCopy: never }) as never,
    getHarness: async () => null,
    dataDir: makeCwd(),
  });
  const { backupId } = await edit.edit({ kind: "local-worktree", folder: cwd }, { kind: "rule-add", behavior: "allow", rule: "Read" });
  await repairClaudeSettings(cwd);
  const cleaned = readFileSync(file, "utf8");
  expect(JSON.parse(cleaned)).toEqual({ permissions: { allow: ["Read"] } });
  await expect(edit.undo(backupId!)).rejects.toMatchObject({ code: "ext-settings-conflict" });
  expect(readFileSync(file, "utf8")).toBe(cleaned);
});
