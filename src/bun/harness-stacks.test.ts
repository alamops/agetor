// POSIX-only test suite (shell/tmux/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

// Harness account stack store (T03): CRUD, blockers, warnings, cooldown and
// task resolution. Restores harness + stack state afterwards.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

process.env.AGETOR_DATA_DIR ??= mkdtempSync(path.join(tmpdir(), "agetor-harness-stacks-"));

type Stacks = typeof import("./harness-stacks.ts");
type Db = typeof import("./db.ts");
let stacks: Stacks;
let dbm: Db;
let restore: () => void;
const homes: string[] = [];

// Ambient credentials in the runner's env (a CI secret, or the
// `CLAUDE_CODE_*_TOKEN` a Claude Code session exports) are login evidence and
// a `process-provider-key` warning for every account. Strip every key the
// evidence check would count for the whole file, then restore it.
const ambientAuth = new Map<string, string | undefined>();

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  const { isHarnessAuthEnvKey } = await import("../shared/harness-mirror.ts");
  for (const key of Object.keys(process.env)) {
    if (isHarnessAuthEnvKey(key)) {
      ambientAuth.set(key, process.env[key]);
      delete process.env[key];
    }
  }
  dbm = await import("./db.ts");
  stacks = await import("./harness-stacks.ts");
  const { snapshotHarnessState } = await import("./test-harness-state.ts");
  restore = snapshotHarnessState();
  for (const id of ["stack-a", "stack-b", "stack-c"]) {
    homes.push(mkdtempSync(path.join(tmpdir(), `agetor-${id}-`)));
    dbm.harnesses.insert({
      id,
      kind: "claude-code",
      label: id,
      home: homes[homes.length - 1]!,
      env: {},
    } as never);
  }
});

if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  restore();
  for (const [key, value] of ambientAuth) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function input(members: string[], extra: Partial<{ label: string; mirrorMode: "full" | "safe" }> = {}) {
  return { label: extra.label ?? "train", kind: "claude-code" as const, members, mirrorMode: extra.mirrorMode };
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("harnessStacks", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("create/list/get keeps order and rejects a second membership", async () => {
    const stack = await stacks.harnessStacks.create(input(["stack-a", "stack-b"]));
    expect(stack.members.map((m) => m.harnessId)).toEqual(["stack-a", "stack-b"]);
    expect((await stacks.harnessStacks.list()).some((s) => s.id === stack.id)).toBe(true);
    await expect(stacks.harnessStacks.create(input(["stack-b", "stack-c"]))).rejects.toThrow();
    await stacks.harnessStacks.delete(stack.id);
    expect(await stacks.harnessStacks.get(stack.id)).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("runtime reads skip member warnings; list and create/update compute them (C6)", async () => {
    // The hot path (`get`/`getByMember`/`resolveForTask`, read on every swap,
    // retry, start and send) must not run install probes, login evidence (a
    // keychain lookup on macOS) or the catalog.
    const services: string[] = [];
    stacks.setLoginEvidenceDepsForTests({
      platform: "darwin",
      keychainProbe: (service) => {
        services.push(service);
        return false;
      },
    });
    const created = await stacks.harnessStacks.create(input(["stack-a", "stack-b"]));
    try {
      expect(created.warnings.map((w) => w.code)).toContain("full-mirror-hooks");
      expect(created.warnings.map((w) => w.code)).toContain("member-logged-out");
      // Same words as the Settings editor's own draft warning (N6).
      expect(created.warnings.find((w) => w.code === "full-mirror-hooks")?.message).toBe(
        "Full mirror copies settings hooks, permissions, status line and helper commands (Codex: notify) onto every backup.",
      );

      services.length = 0;
      stacks.setLoginEvidenceDepsForTests({ platform: "darwin", keychainProbe: (service) => {
        services.push(service);
        return false;
      } });
      expect((await stacks.harnessStacks.get(created.id))!.warnings).toEqual([]);
      expect((await stacks.harnessStacks.getByMember("stack-b"))!.warnings).toEqual([]);
      expect((await stacks.harnessStacks.resolveForTask({ id: "t", agent: "stack-a", harnessState: null } as never))!.stack.warnings)
        .toEqual([]);
      expect(services).toEqual([]);

      const listed = (await stacks.harnessStacks.list()).find((s) => s.id === created.id)!;
      expect(listed.warnings.map((w) => w.code)).toContain("member-logged-out");
      expect(services.length).toBeGreaterThan(0);
      expect((await stacks.harnessStacks.get(created.id, { warnings: true }))!.warnings.map((w) => w.code))
        .toContain("full-mirror-hooks");

      const updated = await stacks.harnessStacks.update(created.id, { mirrorMode: "safe" });
      expect(updated.warnings.map((w) => w.code)).not.toContain("full-mirror-hooks");
      expect(updated.warnings.map((w) => w.code)).toContain("member-logged-out");
    } finally {
      await stacks.harnessStacks.delete(created.id);
      stacks.setLoginEvidenceDepsForTests(null);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("validateMemberRoot refuses an edit that aliases another member's root (C9)", async () => {
    const stack = await stacks.harnessStacks.create(input(["stack-a", "stack-b"]));
    try {
      // Not a member of any stack: nothing to check.
      expect(await stacks.harnessStacks.validateMemberRoot("stack-c", { kind: "claude-code", home: homes[0]!, env: {} }))
        .toBeNull();
      // A fresh, distinct root is fine.
      const fresh = mkdtempSync(path.join(tmpdir(), "agetor-member-root-"));
      expect(await stacks.harnessStacks.validateMemberRoot("stack-b", { kind: "claude-code", home: fresh, env: {} }))
        .toBeNull();
      // Its own current root is fine (it is not compared with itself).
      expect(await stacks.harnessStacks.validateMemberRoot("stack-b", { kind: "claude-code", home: homes[1]!, env: {} }))
        .toBeNull();
      // The primary's root, directly, through a symlink, or via the env map.
      expect(await stacks.harnessStacks.validateMemberRoot("stack-b", { kind: "claude-code", home: homes[0]!, env: {} }))
        .toContain("stack-a");
      const link = path.join(mkdtempSync(path.join(tmpdir(), "agetor-member-link-")), "alias");
      symlinkSync(homes[0]!, link);
      expect(await stacks.harnessStacks.validateMemberRoot("stack-b", { kind: "claude-code", home: link, env: {} }))
        .toContain("share its config directory");
      expect(await stacks.harnessStacks.validateMemberRoot("stack-b", {
        kind: "claude-code",
        home: fresh,
        env: { CLAUDE_CONFIG_DIR: homes[0]! },
      })).toContain("stack-a");
      // A kind change would leave the stack's kind.
      expect(await stacks.harnessStacks.validateMemberRoot("stack-b", { kind: "codex", home: fresh, env: {} }))
        .toContain("remove it from the stack");
    } finally {
      await stacks.harnessStacks.delete(stack.id);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("update reorders and can remove a member", async () => {
    const stack = await stacks.harnessStacks.create(input(["stack-a", "stack-b", "stack-c"]));
    const reordered = await stacks.harnessStacks.update(stack.id, { members: ["stack-c", "stack-a"] });
    expect(reordered.members.map((m) => m.harnessId)).toEqual(["stack-c", "stack-a"]);
    expect(await stacks.harnessStacks.getByMember("stack-b")).toBeNull();
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("blockers: mixed kinds, unknown account, duplicate, same home", async () => {
    dbm.harnesses.insert({
      id: "codex-x",
      kind: "codex",
      label: "codex-x",
      home: mkdtempSync(path.join(tmpdir(), "agetor-codex-x-")),
      env: {},
    } as never);
    const mixed = await stacks.validateInput({ ...input([]), members: ["stack-a", "codex-x"] });
    expect(mixed.blockers.map((b) => b.code)).toContain("mixed-kinds");

    const unknown = await stacks.validateInput(input(["stack-a", "ghost"]));
    expect(unknown.blockers.map((b) => b.code)).toContain("unknown-harness");

    const dup = await stacks.validateInput(input(["stack-a", "stack-a"]));
    expect(dup.blockers.map((b) => b.code)).toContain("duplicate-member");

    // Two DIFFERENT aliases pointing at the same real directory are not
    // distinct accounts — this must be caught by the home check, not merely
    // by the duplicate-id check (the pre-review test re-tested the latter).
    dbm.harnesses.insert({
      id: "stack-a-copy",
      kind: "claude-code",
      label: "stack-a-copy",
      home: homes[0]!,
      env: {},
    } as never);
    const sameHome = (await stacks.validateInput(input(["stack-a", "stack-a-copy"]))).blockers.map((b) => b.code);
    expect(sameHome).toContain("same-home");
    expect(sameHome).not.toContain("duplicate-member");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("warnings: one member, >10 members, full mirror hooks", async () => {
    const one = await stacks.validateInput(input(["stack-a"]));
    expect(one.blockers).toEqual([]);
    expect(one.warnings.map((w) => w.code)).toContain("too-few-members");
    expect(one.warnings.map((w) => w.code)).toContain("full-mirror-hooks");
    const safe = await stacks.validateInput({ ...input(["stack-a"]), mirrorMode: "safe" });
    expect(safe.warnings.map((w) => w.code)).not.toContain("full-mirror-hooks");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("clearLimitState accountWideOnly leaves per-model rows", async () => {
    await stacks.harnessStacks.clearLimitState("stack-a");
    const base = { reason: "quota" as const, resetAtMs: Date.now() + 60_000, message: "m", source: "claude-api-error" as const };
    await stacks.harnessStacks.setLimitState("stack-a", base);
    await stacks.harnessStacks.setLimitState("stack-a", { ...base, model: "m1" });
    await stacks.harnessStacks.clearLimitState("stack-a", { accountWideOnly: true });
    const left = (await stacks.harnessStacks.listLimitStates()).filter((l) => l.harnessId === "stack-a");
    expect(left.map((l) => l.model)).toEqual(["m1"]);
    await stacks.harnessStacks.clearLimitState("stack-a");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cooldown upsert, isCooling, prune and clear", async () => {
    await stacks.harnessStacks.clearLimitState("stack-a");
    const now = 1_000_000;
    await stacks.harnessStacks.setLimitState("stack-a", {
      reason: "quota",
      resetAtMs: now + 60_000,
      message: "usage limit",
      source: "claude-pane",
    }, now);
    expect((await stacks.harnessStacks.isCooling("stack-a", now + 1000))?.reason).toBe("quota");
    expect(await stacks.harnessStacks.isCooling("stack-a", now + 60_001)).toBeNull();
    // Reads filter expired rows out of the payload but never DELETE: the row
    // stays until the boot sweep or the next write prunes it.
    expect((await stacks.harnessStacks.listLimitStates(now + 1000)).map((s) => s.harnessId)).toContain("stack-a");
    expect(await stacks.harnessStacks.listLimitStates(now + 60_001)).toEqual([]);
    expect(await stacks.harnessStacks.getLimitState("stack-a", { now: now + 1000 })).not.toBeNull();
    await stacks.harnessStacks.setLimitState("stack-b", {
      reason: "quota",
      resetAtMs: now + 120_000,
      message: "usage limit",
      source: "claude-pane",
    }, now + 60_001);
    expect(await stacks.harnessStacks.getLimitState("stack-a")).toBeNull();
    await stacks.harnessStacks.clearLimitState("stack-b");
    await stacks.harnessStacks.pruneExpired(now + 60_001);
    expect(await stacks.harnessStacks.getLimitState("stack-a")).toBeNull();

    await stacks.harnessStacks.setLimitState("stack-a", {
      reason: "rate_limit",
      resetAtMs: null,
      message: "429",
      source: "claude-api-error",
    }, now);
    const state = (await stacks.harnessStacks.getLimitState("stack-a", { now }))!;
    expect(state.exhaustedUntilMs).toBe(now + stacks.HARNESS_RATE_LIMIT_COOLDOWN_MS);
    await stacks.harnessStacks.clearLimitState("stack-a");
    expect(await stacks.harnessStacks.getLimitState("stack-a")).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a fallback cooldown never shortens a later provider reset", async () => {
    await stacks.harnessStacks.clearLimitState("stack-a");
    const now = 2_000_000;
    await stacks.harnessStacks.setLimitState("stack-a", {
      reason: "quota",
      resetAtMs: now + 3 * 60 * 60_000,
      message: "usage limit",
      source: "claude-pane",
    }, now);
    // A later rate limit with no reset time would otherwise fall back to 60s
    // and free the account long before the provider reset.
    await stacks.harnessStacks.setLimitState("stack-a", {
      reason: "rate_limit",
      resetAtMs: null,
      message: "429",
      source: "claude-api-error",
    }, now + 1000);
    expect((await stacks.harnessStacks.getLimitState("stack-a", { now: now + 1000 }))!.exhaustedUntilMs)
      .toBe(now + 3 * 60 * 60_000);
    // A provider reset is authoritative even when it is earlier than the
    // stored fallback.
    await stacks.harnessStacks.clearLimitState("stack-a");
    await stacks.harnessStacks.setLimitState("stack-a", {
      reason: "rate_limit",
      resetAtMs: null,
      message: "429",
      source: "claude-api-error",
    }, now);
    await stacks.harnessStacks.setLimitState("stack-a", {
      reason: "quota",
      resetAtMs: now + 30_000,
      message: "usage limit",
      source: "claude-pane",
    }, now);
    expect((await stacks.harnessStacks.getLimitState("stack-a", { now: now + 1000 }))!.exhaustedUntilMs).toBe(now + 30_000);
    await stacks.harnessStacks.clearLimitState("stack-a");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("home-less built-ins resolve the process-level config overrides", () => {
    const prevClaude = process.env.CLAUDE_CONFIG_DIR;
    const prevCodex = process.env.CODEX_HOME;
    process.env.CLAUDE_CONFIG_DIR = "/tmp/agetor-test-claude-env";
    process.env.CODEX_HOME = "/tmp/agetor-test-codex-env";
    try {
      expect(stacks.claudeConfigDirFor({ home: null })).toBe("/tmp/agetor-test-claude-env");
      expect(stacks.claudeJsonDirFor({ home: null })).toBe("/tmp/agetor-test-claude-env");
      expect(stacks.codexHomeFor({ home: null })).toBe("/tmp/agetor-test-codex-env");
      // A harness env map still wins over the process env.
      expect(stacks.claudeConfigDirFor({ home: null, env: { CLAUDE_CONFIG_DIR: "/per-harness" } }))
        .toBe("/per-harness");
      expect(stacks.codexHomeFor({ home: null, env: { CODEX_HOME: "/per-harness-codex" } }))
        .toBe("/per-harness-codex");
    } finally {
      if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevClaude;
      if (prevCodex === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodex;
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("resolveForTask follows the current membership and falls back to the recorded stack", async () => {
    const taskId = randomUUID();
    const stack = await stacks.harnessStacks.create(input(["stack-a", "stack-b"]));
    dbm.tasks.insert({
      id: taskId,
      title: "resolve",
      prompt: "p",
      agent: "stack-a",
      workdir: "/tmp",
      isolation: "none",
      taskType: "task",
      branch: null,
      branchSource: "created",
      worktreePath: null,
      baseRef: null,
      prUrl: null,
      mode: null,
      model: null,
      effort: null,
      speed: "off",
      maxMode: false,
      opencodeServer: "shared",
      references: [],
      backlog: [],
      plans: [],
      draft: null,
      column: "ready",
      runId: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      archivedAt: null,
    } as never);
    const task = dbm.tasks.get(taskId)!;
    expect((await stacks.harnessStacks.resolveForTask(task))?.current).toBe("stack-a");
    dbm.tasks.setHarnessState(taskId, {
      stackId: stack.id,
      position: 0,
      tried: [],
      pendingSwap: null,
      allExhausted: null,
      lastMove: null,
    });
    expect((await stacks.harnessStacks.resolveForTask(dbm.tasks.get(taskId)!))?.stack.id).toBe(stack.id);

    // The account is edited into a DIFFERENT stack while the recorded state
    // still names the old one. The current membership must win: failover (and
    // the next manual Run) follows the account, never the stale train.
    const other = await stacks.harnessStacks.create({ ...input(["stack-c"]), label: "other" });
    await stacks.harnessStacks.update(stack.id, { members: ["stack-b"] });
    await stacks.harnessStacks.update(other.id, { members: ["stack-c", "stack-a"] });
    const moved = (await stacks.harnessStacks.resolveForTask(dbm.tasks.get(taskId)!))!;
    expect(moved.stack.id).toBe(other.id);
    expect(moved.position).toBe(1);
    expect(moved.orphaned).toBe(false);

    // Removed from every stack mid-flight: the recorded stack still resolves
    // (orphaned) so nothing silently starts fresh on the next turn.
    await stacks.harnessStacks.update(other.id, { members: ["stack-c"] });
    const orphaned = await stacks.harnessStacks.resolveForTask(dbm.tasks.get(taskId)!);
    expect(orphaned?.orphaned).toBe(true);
    expect(orphaned?.stack.id).toBe(stack.id);

    await stacks.harnessStacks.delete(other.id);
    await stacks.harnessStacks.delete(stack.id);
    expect(dbm.tasks.get(taskId)?.harnessState).toBeNull();
    dbm.tasks.delete(taskId);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("deleting a stack member re-packs the surviving ranks (R13-M1)", async () => {
    // Deleting a member account used to drop its row through the (since
    // removed, migration 085) FK cascade and leave a gap in the stored
    // position (0, 2). The swap divider then rendered an impossible "3/2" and
    // the reader trusted the stale rank. `harnesses.delete` now deletes the
    // membership explicitly and renumbers, and `toStack` derives from the
    // array index, so both a fresh delete and pre-fix data read back
    // contiguously.
    const ids = ["ren-a", "ren-b", "ren-c"];
    for (const id of ids) {
      dbm.harnesses.insert({
        id,
        kind: "claude-code",
        label: id,
        home: mkdtempSync(path.join(tmpdir(), `agetor-${id}-`)),
        env: {},
      } as never);
    }
    const stack = await stacks.harnessStacks.create(input(ids));
    expect(stack.members.map((m) => m.position)).toEqual([0, 1, 2]);

    // Delete the PRIMARY through the harness row (`harnesses.delete`).
    dbm.harnesses.delete("ren-a");
    const after = (await stacks.harnessStacks.get(stack.id))!;
    expect(after.members.map((m) => m.harnessId)).toEqual(["ren-b", "ren-c"]);
    expect(after.members.map((m) => m.position)).toEqual([0, 1]);
    // The stored ranks are re-packed too, not merely hidden by the reader.
    const stored = dbm.db
      .query<{ harness_id: string; position: number }, [string]>(
        `SELECT harness_id, position FROM harness_stack_members WHERE stack_id = ? ORDER BY position ASC`,
      )
      .all(stack.id);
    expect(stored).toEqual([
      { harness_id: "ren-b", position: 0 },
      { harness_id: "ren-c", position: 1 },
    ]);

    // A task on the last member now reports position 1 of 2, never 3 of 2.
    const taskId = randomUUID();
    dbm.tasks.insert({
      id: taskId,
      title: "renumber",
      prompt: "p",
      agent: "ren-c",
      workdir: "/tmp",
      isolation: "none",
      taskType: "task",
      branch: null,
      branchSource: "created",
      worktreePath: null,
      baseRef: null,
      prUrl: null,
      mode: null,
      model: null,
      effort: null,
      speed: "off",
      maxMode: false,
      opencodeServer: "shared",
      references: [],
      backlog: [],
      plans: [],
      draft: null,
      column: "ready",
      runId: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      archivedAt: null,
    } as never);
    const resolved = (await stacks.harnessStacks.resolveForTask(dbm.tasks.get(taskId)!))!;
    expect(resolved.position).toBe(1);
    expect(resolved.stack.members.length).toBe(2);
    expect(resolved.position + 1).toBeLessThanOrEqual(resolved.stack.members.length);

    // Defensive read: a database written BEFORE the renumber fix (a real gap
    // in the stored rank) still reports contiguous positions.
    dbm.db.run(
      `UPDATE harness_stack_members SET position = 2 WHERE stack_id = ? AND harness_id = ?`,
      [stack.id, "ren-c"],
    );
    expect((await stacks.harnessStacks.get(stack.id))!.members.map((m) => m.position)).toEqual([0, 1]);

    dbm.tasks.delete(taskId);
    await stacks.harnessStacks.delete(stack.id);
    dbm.harnesses.delete("ren-b");
    dbm.harnesses.delete("ren-c");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("effective homes are the CLI config roots", () => {
    const claude = dbm.harnesses.getByIdOrKind("stack-a")!;
    expect(stacks.effectiveHome(claude)).toBe(claude.home!);
    expect(stacks.claudeConfigDirFor(claude)).toBe(claude.home!);
    const builtin = dbm.harnesses.getByIdOrKind("claude-code")!;
    expect(stacks.effectiveHome(builtin)).toContain(".claude");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("effective homes honor the harness env map's CLAUDE_CONFIG_DIR / CODEX_HOME", async () => {
    // `harnessEnv` layers the env map over the home-derived value, so the CLI
    // really reads the override. The resolver must agree, or the mirror and a
    // session transfer target the wrong directory (a swap then blocks on
    // no-session).
    const overrideDir = mkdtempSync(path.join(tmpdir(), "agetor-env-claude-"));
    dbm.harnesses.insert({
      id: "env-claude-override",
      kind: "claude-code",
      label: "env-claude-override",
      home: mkdtempSync(path.join(tmpdir(), "agetor-env-claude-home-")),
      env: { CLAUDE_CONFIG_DIR: overrideDir },
    } as never);
    const claude = dbm.harnesses.getByIdOrKind("env-claude-override")!;
    expect(stacks.effectiveHome(claude)).toBe(overrideDir);
    expect(stacks.claudeConfigDirFor(claude)).toBe(overrideDir);
    // `.claude.json` follows the pinned config root, not the home field.
    expect(stacks.claudeJsonDirFor(claude)).toBe(overrideDir);

    const codexOverrideDir = mkdtempSync(path.join(tmpdir(), "agetor-env-codex-"));
    dbm.harnesses.insert({
      id: "env-codex-override",
      kind: "codex",
      label: "env-codex-override",
      home: mkdtempSync(path.join(tmpdir(), "agetor-env-codex-home-")),
      env: { CODEX_HOME: codexOverrideDir },
    } as never);
    const codex = dbm.harnesses.getByIdOrKind("env-codex-override")!;
    expect(stacks.effectiveHome(codex)).toBe(codexOverrideDir);
    expect(stacks.codexHomeFor(codex)).toBe(codexOverrideDir);

    // An env-only account (no `home`) resolves from the env map too.
    dbm.harnesses.insert({
      id: "env-only-claude",
      kind: "claude-code",
      label: "env-only-claude",
      home: null,
      env: { CLAUDE_CONFIG_DIR: overrideDir },
    } as never);
    expect(stacks.claudeConfigDirFor(dbm.harnesses.getByIdOrKind("env-only-claude")!)).toBe(overrideDir);

    // Two accounts with different home fields but the same effective config
    // root are the SAME account on disk — the stack validation must block it.
    dbm.harnesses.insert({
      id: "env-claude-same-root",
      kind: "claude-code",
      label: "env-claude-same-root",
      home: mkdtempSync(path.join(tmpdir(), "agetor-env-claude-home2-")),
      env: { CLAUDE_CONFIG_DIR: overrideDir },
    } as never);
    const clash = await stacks.validateInput(input(["env-claude-override", "env-claude-same-root"]));
    expect(clash.blockers.map((b) => b.code)).toContain("same-home");
  }, 15_000);
});

// Login evidence is what decides whether a stack may Run or fail over to an
// account at all, so every supported auth shape needs a case (R15-M1).
describe.skipIf(AGETOR_WINDOWS_SKIP)("loginEvidence", () => {
  const cleared = [
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_SECURESTORAGE_CONFIG_DIR",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "AWS_PROFILE",
    "AWS_ROLE_ARN",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_WEB_IDENTITY_TOKEN_FILE",
    "AZURE_OPENAI_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "CODEX_HOME",
    "OPENAI_API_KEY",
    "CODEX_API_KEY",
    "OPENAI_BASE_URL",
  ];
  const saved = new Map<string, string | undefined>();

  beforeAll(() => {
    for (const key of cleared) {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
    // The cases below predate the macOS keychain lookup: a fixture account
    // with no credential file has no keychain item either.
    stacks.setLoginEvidenceDepsForTests({ keychainProbe: () => false });
  });
  afterAll(() => {
    stacks.setLoginEvidenceDepsForTests(null);
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  function claudeHome(files: Record<string, string> = {}): string {
    const home = mkdtempSync(path.join(tmpdir(), "agetor-login-"));
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(home, rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
    return home;
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("Claude: credentials file, settings.json env, helper and env map all count", () => {
    const creds = claudeHome({ ".credentials.json": "{}" });
    expect(stacks.loginEvidence({ kind: "claude-code", home: creds, env: {} } as never)).toBe(true);

    const settingsEnv = claudeHome({
      "settings.json": JSON.stringify({ env: { ANTHROPIC_API_KEY: "sk-test" } }),
    });
    expect(stacks.loginEvidence({ kind: "claude-code", home: settingsEnv, env: {} } as never)).toBe(true);

    const helper = claudeHome({
      "settings.json": JSON.stringify({ apiKeyHelper: "/usr/local/bin/get-key" }),
    });
    expect(stacks.loginEvidence({ kind: "claude-code", home: helper, env: {} } as never)).toBe(true);

    const envMap = claudeHome();
    expect(
      stacks.loginEvidence({ kind: "claude-code", home: envMap, env: { ANTHROPIC_AUTH_TOKEN: "tok" } } as never),
    ).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Claude: a symlinked credentials file is login evidence, not a logout (R17-S2)", () => {
    const home = claudeHome({ "dotfiles/creds.json": "{}" });
    symlinkSync(path.join(home, "dotfiles", "creds.json"), path.join(home, ".credentials.json"));
    expect(stacks.loginEvidence({ kind: "claude-code", home, env: {} } as never)).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Claude: a Bedrock/Vertex/custom-provider setup fails open, a bare home is logged out", () => {
    const bedrock = claudeHome({
      "settings.json": JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: "1" } }),
    });
    expect(stacks.loginEvidence({ kind: "claude-code", home: bedrock, env: {} } as never)).toBeNull();

    const vertex = claudeHome({
      "settings.json": JSON.stringify({ env: { CLAUDE_CODE_USE_VERTEX: "1" } }),
    });
    expect(stacks.loginEvidence({ kind: "claude-code", home: vertex, env: {} } as never)).toBeNull();

    const gateway = claudeHome({
      "settings.json": JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://gateway.example" } }),
    });
    expect(stacks.loginEvidence({ kind: "claude-code", home: gateway, env: {} } as never)).toBeNull();

    const awsProfile = claudeHome({
      "settings.json": JSON.stringify({ env: { AWS_PROFILE: "bedrock" } }),
    });
    // A cloud key with no provider selector says nothing about Claude (finding
    // 10); with a selector in the same scope it is unknown, never logged in.
    expect(stacks.loginEvidence({ kind: "claude-code", home: awsProfile, env: {} } as never)).toBe(false);
    const awsSelected = claudeHome({
      "settings.json": JSON.stringify({ env: { AWS_PROFILE: "bedrock", CLAUDE_CODE_USE_BEDROCK: "1" } }),
    });
    expect(stacks.loginEvidence({ kind: "claude-code", home: awsSelected, env: {} } as never)).toBeNull();

    const bare = claudeHome();
    expect(stacks.loginEvidence({ kind: "claude-code", home: bare, env: {} } as never)).toBe(false);

    // A present-but-unparseable settings.json cannot be judged; never call it
    // logged out.
    const broken = claudeHome({ "settings.json": "{not json" });
    expect(stacks.loginEvidence({ kind: "claude-code", home: broken, env: {} } as never)).toBeNull();

    // The built-in account authenticates through the macOS keychain.
    expect(stacks.loginEvidence({ kind: "claude-code", home: null, env: {} } as never)).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Claude: a process-level cloud/gateway selector fails open (review M1)", () => {
    const bare = claudeHome();
    const saved = new Map<string, string | undefined>();
    const set = (key: string, value: string) => {
      saved.set(key, process.env[key]);
      process.env[key] = value;
    };
    try {
      set("CLAUDE_CODE_USE_BEDROCK", "1");
      expect(stacks.loginEvidence({ kind: "claude-code", home: bare, env: {} } as never)).toBeNull();
      delete process.env.CLAUDE_CODE_USE_BEDROCK;

      set("CLAUDE_CODE_USE_VERTEX", "1");
      expect(stacks.loginEvidence({ kind: "claude-code", home: bare, env: {} } as never)).toBeNull();
      delete process.env.CLAUDE_CODE_USE_VERTEX;

      set("ANTHROPIC_BASE_URL", "https://gateway.example");
      expect(stacks.loginEvidence({ kind: "claude-code", home: bare, env: {} } as never)).toBeNull();
      delete process.env.ANTHROPIC_BASE_URL;

      // The selectors are kind-scoped: a Codex endpoint cannot make Claude's
      // evidence unknowable (that would only weaken the warning).
      set("OPENAI_BASE_URL", "https://example.invalid/v1");
      expect(stacks.loginEvidence({ kind: "claude-code", home: bare, env: {} } as never)).toBe(false);
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Codex: auth.json, env key, and a custom provider fails open", () => {
    const authHome = mkdtempSync(path.join(tmpdir(), "agetor-login-codex-"));
    mkdirSync(path.join(authHome, ".codex"), { recursive: true });
    writeFileSync(path.join(authHome, ".codex", "auth.json"), "{}");
    expect(stacks.loginEvidence({ kind: "codex", home: authHome, env: {} } as never)).toBe(true);

    const envHome = mkdtempSync(path.join(tmpdir(), "agetor-login-codex-"));
    expect(
      stacks.loginEvidence({ kind: "codex", home: envHome, env: { OPENAI_API_KEY: "sk-test" } } as never),
    ).toBe(true);

    const providerHome = mkdtempSync(path.join(tmpdir(), "agetor-login-codex-"));
    mkdirSync(path.join(providerHome, ".codex"), { recursive: true });
    writeFileSync(
      path.join(providerHome, ".codex", "config.toml"),
      'model_provider = "azure"\n[model_providers.azure]\nbase_url = "https://example.openai.azure.com"\n',
    );
    expect(stacks.loginEvidence({ kind: "codex", home: providerHome, env: {} } as never)).toBeNull();

    const bareHome = mkdtempSync(path.join(tmpdir(), "agetor-login-codex-"));
    expect(stacks.loginEvidence({ kind: "codex", home: bareHome, env: {} } as never)).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Codex: a symlinked auth.json is login evidence (R17-S2)", () => {
    const home = mkdtempSync(path.join(tmpdir(), "agetor-login-codex-link-"));
    mkdirSync(path.join(home, ".codex"), { recursive: true });
    writeFileSync(path.join(home, ".codex", "auth-real.json"), "{}");
    symlinkSync(path.join(home, ".codex", "auth-real.json"), path.join(home, ".codex", "auth.json"));
    expect(stacks.loginEvidence({ kind: "codex", home, env: {} } as never)).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Codex: a process selector or an uninspectable config.toml fails open (review M1 + nit)", () => {
    const saved = new Map<string, string | undefined>();
    const set = (key: string, value: string) => {
      saved.set(key, process.env[key]);
      process.env[key] = value;
    };
    try {
      // A process-level custom endpoint applies to every Codex spawn.
      set("OPENAI_BASE_URL", "https://example.invalid/v1");
      const bare = mkdtempSync(path.join(tmpdir(), "agetor-login-codex-proc-"));
      expect(stacks.loginEvidence({ kind: "codex", home: bare, env: {} } as never)).toBeNull();
      delete process.env.OPENAI_BASE_URL;

      // Present but not a readable regular file: it might select a provider,
      // so it must never read as logged out.
      const blocked = mkdtempSync(path.join(tmpdir(), "agetor-login-codex-dir-"));
      mkdirSync(path.join(blocked, ".codex", "config.toml"), { recursive: true });
      expect(stacks.loginEvidence({ kind: "codex", home: blocked, env: {} } as never)).toBeNull();
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  // Review B1: on macOS, Claude Code keeps a CLAUDE_CONFIG_DIR account's
  // OAuth login in the keychain and writes no `.credentials.json`. Every real
  // backup account looked logged out, so failover skipped all of them.
  describe.skipIf(AGETOR_WINDOWS_SKIP)("macOS keychain login (B1)", () => {
    // Restore the defaults (N10b). Under `bun test` the default probe answers
    // "no item" without touching the real keychain, as the outer fixture did.
    afterAll(() => stacks.setLoginEvidenceDepsForTests(null));

    function probeRecording(result: boolean | null) {
      const services: string[] = [];
      const probe = (service: string) => {
        services.push(service);
        return result;
      };
      return { services, probe };
    }

    test.skipIf(AGETOR_WINDOWS_SKIP)("darwin + pinned dir + no credentials file: the keychain item decides", () => {
      const home = claudeHome();
      const expected = `Claude Code-credentials-${createHash("sha256").update(home).digest("hex").slice(0, 8)}`;

      const found = probeRecording(true);
      stacks.setLoginEvidenceDepsForTests({ platform: "darwin", keychainProbe: found.probe });
      expect(stacks.loginEvidence({ kind: "claude-code", home, env: {} } as never)).toBe(true);
      expect(found.services).toEqual([expected]);

      const missing = probeRecording(false);
      stacks.setLoginEvidenceDepsForTests({ platform: "darwin", keychainProbe: missing.probe });
      expect(stacks.loginEvidence({ kind: "claude-code", home, env: {} } as never)).toBe(false);

      // A failed lookup (timeout, locked keychain, no `security`) is unknown,
      // never a logout.
      const broken = probeRecording(null);
      stacks.setLoginEvidenceDepsForTests({ platform: "darwin", keychainProbe: broken.probe });
      expect(stacks.loginEvidence({ kind: "claude-code", home, env: {} } as never)).toBeNull();
    });

    test.skipIf(AGETOR_WINDOWS_SKIP)("the env map's CLAUDE_CONFIG_DIR is the hashed value, as given", () => {
      const home = claudeHome();
      const pinned = claudeHome();
      const rec = probeRecording(true);
      stacks.setLoginEvidenceDepsForTests({ platform: "darwin", keychainProbe: rec.probe });
      expect(stacks.loginEvidence({ kind: "claude-code", home, env: { CLAUDE_CONFIG_DIR: pinned } } as never)).toBe(true);
      expect(rec.services).toEqual([
        `Claude Code-credentials-${createHash("sha256").update(pinned).digest("hex").slice(0, 8)}`,
      ]);
    });

    test.skipIf(AGETOR_WINDOWS_SKIP)("a credentials file still wins without a lookup", () => {
      const home = claudeHome({ ".credentials.json": "{}" });
      const rec = probeRecording(false);
      stacks.setLoginEvidenceDepsForTests({ platform: "darwin", keychainProbe: rec.probe });
      expect(stacks.loginEvidence({ kind: "claude-code", home, env: {} } as never)).toBe(true);
      expect(rec.services).toEqual([]);
    });

    test.skipIf(AGETOR_WINDOWS_SKIP)("non-darwin is unchanged: no file means logged out, no lookup", () => {
      const home = claudeHome();
      const rec = probeRecording(true);
      stacks.setLoginEvidenceDepsForTests({ platform: "linux", keychainProbe: rec.probe });
      expect(stacks.loginEvidence({ kind: "claude-code", home, env: {} } as never)).toBe(false);
      expect(rec.services).toEqual([]);
    });

    test.skipIf(AGETOR_WINDOWS_SKIP)("the built-in account (no config dir) stays unknown without a lookup", () => {
      const rec = probeRecording(false);
      stacks.setLoginEvidenceDepsForTests({ platform: "darwin", keychainProbe: rec.probe });
      expect(stacks.loginEvidence({ kind: "claude-code", home: null, env: {} } as never)).toBeNull();
      expect(rec.services).toEqual([]);
    });

    test.skipIf(AGETOR_WINDOWS_SKIP)("the lookup is cached per service", () => {
      const home = claudeHome();
      const rec = probeRecording(true);
      stacks.setLoginEvidenceDepsForTests({ platform: "darwin", keychainProbe: rec.probe });
      stacks.loginEvidence({ kind: "claude-code", home, env: {} } as never);
      stacks.loginEvidence({ kind: "claude-code", home, env: {} } as never);
      expect(rec.services.length).toBe(1);
    });

    test.skipIf(AGETOR_WINDOWS_SKIP)("an async lookup never blocks: unknown until it lands, one lookup per service (R-S10)", async () => {
      const home = claudeHome();
      const calls: string[] = [];
      let release!: (value: boolean | null) => void;
      const pending = new Promise<boolean | null>((resolve) => { release = resolve; });
      stacks.setLoginEvidenceDepsForTests({
        platform: "darwin",
        keychainProbe: (service) => {
          calls.push(service);
          return pending;
        },
      });
      const harness = { kind: "claude-code", home, env: {} } as never;
      // A miss returns unknown at once and starts one background lookup…
      expect(stacks.loginEvidence(harness)).toBeNull();
      // …which a second reader joins instead of starting another.
      expect(stacks.loginEvidence(harness)).toBeNull();
      expect(calls).toHaveLength(1);
      release(false);
      await stacks.settleKeychainProbesForTests();
      expect(stacks.loginEvidence(harness)).toBe(false);
      expect(calls).toHaveLength(1);
    });

    test.skipIf(AGETOR_WINDOWS_SKIP)("a stale answer is served while one background refresh runs (R-S10)", async () => {
      const home = claudeHome();
      let answer: boolean | null = true;
      let calls = 0;
      stacks.setLoginEvidenceDepsForTests({
        platform: "darwin",
        keychainProbe: async () => {
          calls++;
          return answer;
        },
      });
      const harness = { kind: "claude-code", home, env: {} } as never;
      expect(stacks.loginEvidence(harness)).toBeNull();
      await stacks.settleKeychainProbesForTests();
      expect(stacks.loginEvidence(harness)).toBe(true);
      expect(calls).toBe(1);
      // A minute later the entry is stale: the old answer is served while the
      // refresh runs, then the new one.
      answer = false;
      const realNow = Date.now;
      Date.now = () => realNow() + 61_000;
      try {
        expect(stacks.loginEvidence(harness)).toBe(true);
        expect(stacks.loginEvidence(harness)).toBe(true);
        expect(calls).toBe(2);
        await stacks.settleKeychainProbesForTests();
        expect(stacks.loginEvidence(harness)).toBe(false);
      } finally {
        Date.now = realNow;
      }
    });

    test.skipIf(AGETOR_WINDOWS_SKIP)("the real lookup: existence-only argv and the exit-code mapping, through an injected runner (R-S10)", async () => {
      const home = claudeHome();
      const service = `Claude Code-credentials-${createHash("sha256").update(home).digest("hex").slice(0, 8)}`;
      const runs: Array<{ argv: string[]; timeoutMs: number }> = [];
      let exit: number | null = 0;
      stacks.setLoginEvidenceDepsForTests({
        platform: "darwin",
        securityRunner: async (argv, timeoutMs) => {
          runs.push({ argv, timeoutMs });
          return exit;
        },
      });
      const harness = { kind: "claude-code", home, env: {} } as never;
      expect(stacks.loginEvidence(harness)).toBeNull();
      await stacks.settleKeychainProbesForTests();
      expect(stacks.loginEvidence(harness)).toBe(true);
      // Never `-w`/`-g`: the secret is never read.
      expect(runs).toEqual([{ argv: ["/usr/bin/security", "find-generic-password", "-s", service], timeoutMs: 2_000 }]);

      for (const [code, expected] of [[0, true], [44, false], [1, null], [51, null], [null, null]] as const) {
        exit = code;
        expect(await stacks.securityItemExists(service, async () => exit)).toBe(expected);
      }
      expect(await stacks.securityItemExists(service, async () => { throw new Error("spawn failed"); })).toBeNull();
    });

    test.skipIf(AGETOR_WINDOWS_SKIP)("the real runner reports exit codes and maps a timeout to null (R-S10)", async () => {
      expect(await stacks.runSecurity(["/bin/sh", "-c", "exit 44"], 2_000)).toBe(44);
      expect(await stacks.runSecurity(["/bin/sh", "-c", "exit 0"], 2_000)).toBe(0);
      expect(await stacks.runSecurity(["/bin/sh", "-c", "sleep 5"], 100)).toBeNull();
      expect(await stacks.runSecurity(["/nonexistent/agetor-security-probe"], 2_000)).toBeNull();
    });

    test.skipIf(AGETOR_WINDOWS_SKIP)("service name: sha256 of the dir string exactly (trailing slash and secure-storage override)", () => {
      expect(stacks.claudeKeychainServiceFor({ home: null }, "/Users/alice/.agetor/harnesses/claude-backup"))
        .toBe("Claude Code-credentials-111767e8");
      expect(stacks.claudeKeychainServiceFor({ home: null }, "/Users/alice/.agetor/harnesses/claude-backup/"))
        .toBe("Claude Code-credentials-c70e3e00");
      expect(stacks.claudeKeychainServiceFor(
        { home: null, env: { CLAUDE_SECURESTORAGE_CONFIG_DIR: "/srv/secure-store" } },
        "/ignored",
      )).toBe("Claude Code-credentials-523ed66e");
      // Set but empty selects the unsuffixed shared item: unattributable.
      expect(stacks.claudeKeychainServiceFor({ home: null, env: { CLAUDE_SECURESTORAGE_CONFIG_DIR: "" } }, "/x"))
        .toBeNull();
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Codex: a keyring/auto credential store with no auth.json is unknown, not logged out (S19)", () => {
    for (const store of ["keyring", "auto"]) {
      const home = mkdtempSync(path.join(tmpdir(), "agetor-login-codex-keyring-"));
      mkdirSync(path.join(home, ".codex"), { recursive: true });
      writeFileSync(path.join(home, ".codex", "config.toml"), `cli_auth_credentials_store = "${store}"\n`);
      expect(stacks.loginEvidence({ kind: "codex", home, env: {} } as never)).toBeNull();
    }
    const fileStore = mkdtempSync(path.join(tmpdir(), "agetor-login-codex-filestore-"));
    mkdirSync(path.join(fileStore, ".codex"), { recursive: true });
    writeFileSync(path.join(fileStore, ".codex", "config.toml"), `cli_auth_credentials_store = "file"\n`);
    expect(stacks.loginEvidence({ kind: "codex", home: fileStore, env: {} } as never)).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Codex: an env-map HOME with no CODEX_HOME reads <HOME>/.codex (S17)", () => {
    const realHome = mkdtempSync(path.join(tmpdir(), "agetor-login-codex-envhome-"));
    mkdirSync(path.join(realHome, ".codex"), { recursive: true });
    writeFileSync(path.join(realHome, ".codex", "auth.json"), "{}");
    expect(stacks.loginEvidence({ kind: "codex", home: null, env: { HOME: realHome } } as never)).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a process-level cloud credential warns on stack creation (R15-S2)", async () => {
    const previous = process.env.AWS_SECRET_ACCESS_KEY;
    const selector = process.env.CLAUDE_CODE_USE_BEDROCK;
    process.env.AWS_SECRET_ACCESS_KEY = "aws-secret";
    try {
      // No selector: the AWS key is not Claude's, so no warning.
      expect((await stacks.validateInput(input(["stack-a", "stack-b"]))).warnings.some((w) => w.code === "process-provider-key")).toBe(false);
      process.env.CLAUDE_CODE_USE_BEDROCK = "1";
      const warnings = (await stacks.validateInput(input(["stack-a", "stack-b"]))).warnings;
      const warning = warnings.find((w) => w.code === "process-provider-key");
      expect(warning?.message).toContain("AWS_SECRET_ACCESS_KEY");
    } finally {
      if (previous === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = previous;
      if (selector === undefined) delete process.env.CLAUDE_CODE_USE_BEDROCK;
      else process.env.CLAUDE_CODE_USE_BEDROCK = selector;
    }
    // A credential for a provider this kind never reads must not warn.
    const github = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "gh-token";
    try {
      const warnings = (await stacks.validateInput(input(["stack-a", "stack-b"]))).warnings;
      expect(warnings.some((w) => w.code === "process-provider-key")).toBe(false);
    } finally {
      if (github === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = github;
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("per-model cooldowns, conditional clear and optimistic edits (087)", () => {
  const sig = (model: string | null, resetAtMs: number) => ({
    reason: "quota" as const,
    resetAtMs,
    message: "usage limit",
    source: "codex-error" as const,
    model,
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a model row only cools tasks on that model; the later-expiring of account and model wins", async () => {
    const hs = stacks.harnessStacks;
    await hs.clearLimitState("stack-a");
    const now = 5_000_000;
    await hs.setLimitState("stack-a", sig("m1", now + 10_000), now);
    expect((await hs.isCooling("stack-a", now + 1, "m1"))?.model).toBe("m1");
    expect(await hs.isCooling("stack-a", now + 1, "m2")).toBeNull();
    expect(await hs.isCooling("stack-a", now + 1)).toBeNull();
    await hs.setLimitState("stack-a", sig(null, now + 50_000), now);
    expect((await hs.getLimitState("stack-a", { model: "m1", now: now + 1 }))?.exhaustedUntilMs).toBe(now + 50_000);
    expect((await hs.getLimitState("stack-a", { model: "m1", now: now + 1 }))?.model).toBeNull();
    expect((await hs.listLimitStates(now + 1)).map((s) => s.model).sort()).toEqual([null, "m1"].sort());
    // The model row's own fallback applies; the account row (50s) stays a separate row.
    await hs.setLimitState("stack-a", { ...sig("m1", 0), resetAtMs: null, reason: "rate_limit" }, now + 1);
    expect((await hs.getLimitState("stack-a", { model: "m1", now: now + 2 }))?.exhaustedUntilMs)
      .toBe(now + 1 + stacks.HARNESS_RATE_LIMIT_COOLDOWN_MS);
    expect((await hs.getLimitState("stack-a", { model: "m1", now: now + 2 }))?.model).toBe("m1");
    await hs.clearLimitState("stack-a");
    expect((await hs.listLimitStates(now + 1)).filter((s) => s.harnessId === "stack-a")).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("clearLimitState with startedAtMs spares a limit recorded after the turn started and other models", async () => {
    const hs = stacks.harnessStacks;
    await hs.clearLimitState("stack-a");
    const now = 6_000_000;
    await hs.setLimitState("stack-a", sig(null, now + 9000), now + 100);
    await hs.setLimitState("stack-a", sig("m1", now + 9000), now - 100);
    await hs.setLimitState("stack-a", sig("m2", now + 9000), now - 100);
    await hs.clearLimitState("stack-a", { startedAtMs: now, model: "m1" });
    const left = (await hs.listLimitStates(now)).filter((s) => s.harnessId === "stack-a").map((s) => s.model);
    expect(left.sort()).toEqual([null, "m2"].sort());
    await hs.clearLimitState("stack-a", { startedAtMs: now + 100 });
    expect((await hs.listLimitStates(now)).filter((s) => s.harnessId === "stack-a").map((s) => s.model)).toEqual(["m2"]);
    await hs.clearLimitState("stack-a", { model: "m2" });
    expect((await hs.listLimitStates(now)).filter((s) => s.harnessId === "stack-a")).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("update with a stale expectedUpdatedAt throws StackChangedError carrying the stored stack", async () => {
    const stack = await stacks.harnessStacks.create(input(["stack-a", "stack-b"]));
    const edited = await stacks.harnessStacks.update(stack.id, { label: "one", expectedUpdatedAt: stack.updatedAt });
    expect(edited.updatedAt).toBeGreaterThan(stack.updatedAt);
    let caught: unknown;
    try {
      await stacks.harnessStacks.update(stack.id, { label: "two", expectedUpdatedAt: stack.updatedAt });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(stacks.StackChangedError);
    expect((caught as InstanceType<typeof stacks.StackChangedError>).current.label).toBe("one");
    expect((await stacks.harnessStacks.get(stack.id))?.label).toBe("one");
    // Omitted = last write wins.
    expect((await stacks.harnessStacks.update(stack.id, { label: "three" })).label).toBe("three");
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cloud credential keys are login evidence only under a provider selector, and then unknown", () => {
    const home = mkdtempSync(path.join(tmpdir(), "agetor-cloud-"));
    homes.push(home);
    const ev = (env: Record<string, string>) =>
      stacks.loginEvidence({ kind: "claude-code", home, env } as never);
    expect(ev({ AWS_SECRET_ACCESS_KEY: "x" })).toBe(false);
    expect(ev({ AWS_SECRET_ACCESS_KEY: "x", CLAUDE_CODE_USE_BEDROCK: "1" })).toBeNull();
    expect(ev({ ANTHROPIC_API_KEY: "x" })).toBe(true);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("TT-B: cooldown reads never write, same-millisecond edits conflict, cloud keys are not login evidence", () => {
  const sigFor = (model: string | null, resetAtMs: number) => ({
    reason: "quota" as const,
    resetAtMs,
    message: "usage limit",
    source: "codex-error" as const,
    model,
  });
  const rowCount = () =>
    dbm.db.query<{ n: number }, [string]>(`SELECT COUNT(*) AS n FROM harness_limit_state WHERE harness_id = ?`).get("stack-c")!.n;

  test.skipIf(AGETOR_WINDOWS_SKIP)("getLimitState, isCooling and listLimitStates never DELETE an expired row (a GET must not write)", async () => {
    const hs = stacks.harnessStacks;
    await hs.clearLimitState("stack-c");
    const now = 9_000_000;
    await hs.setLimitState("stack-c", sigFor(null, now + 1000), now);
    await hs.setLimitState("stack-c", sigFor("m1", now + 1000), now);
    expect(rowCount()).toBe(2);
    const later = now + 5000;
    expect(await hs.getLimitState("stack-c", { now: later, model: "m1" })).toBeNull();
    expect(await hs.isCooling("stack-c", later, "m1")).toBeNull();
    expect((await hs.listLimitStates(later)).filter((s) => s.harnessId === "stack-c")).toEqual([]);
    // Observed through the changes counter as well as the row count.
    const before = dbm.db.query<{ n: number }, []>(`SELECT total_changes() AS n`).get()!.n;
    await hs.getLimitState("stack-c", { now: later });
    await hs.listLimitStates(later);
    expect(dbm.db.query<{ n: number }, []>(`SELECT total_changes() AS n`).get()!.n).toBe(before);
    expect(rowCount()).toBe(2);
    await hs.clearLimitState("stack-c");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a provider reset replaces the stored row for the same (account, model) and a fallback keeps the later one per model", async () => {
    const hs = stacks.harnessStacks;
    await hs.clearLimitState("stack-c");
    const now = 9_500_000;
    await hs.setLimitState("stack-c", sigFor("m1", now + 50_000), now);
    await hs.setLimitState("stack-c", sigFor("m1", now + 20_000), now + 1);
    expect((await hs.getLimitState("stack-c", { model: "m1", now: now + 2 }))?.exhaustedUntilMs).toBe(now + 20_000);
    // A fallback for a DIFFERENT model must not touch the m1 row.
    await hs.setLimitState("stack-c", { ...sigFor("m2", 0), resetAtMs: null, reason: "rate_limit" }, now + 3);
    expect((await hs.getLimitState("stack-c", { model: "m1", now: now + 4 }))?.exhaustedUntilMs).toBe(now + 20_000);
    await hs.clearLimitState("stack-c");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("two edits inside one millisecond still conflict, and the refused write does not happen", async () => {
    const stack = await stacks.harnessStacks.create(input(["stack-a", "stack-b"], { label: "same-ms" }));
    const realNow = Date.now;
    try {
      // The clock reads at or before the stored stamp, as two edits in one
      // millisecond would: a stamp of `now` alone would repeat.
      Date.now = () => stack.updatedAt;
      const first = await stacks.harnessStacks.update(stack.id, { label: "editor-a", expectedUpdatedAt: stack.updatedAt });
      expect(first.updatedAt).toBeGreaterThan(stack.updatedAt);
      await expect(
        stacks.harnessStacks.update(stack.id, { label: "editor-b", expectedUpdatedAt: stack.updatedAt }),
      ).rejects.toThrow(stacks.StackChangedError);
      expect((await stacks.harnessStacks.get(stack.id))?.label).toBe("editor-a");
    } finally {
      Date.now = realNow;
      await stacks.harnessStacks.delete(stack.id);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an account delete bumps the stack's updated_at, so a stale editor conflicts (D16)", async () => {
    const ids = ["x", "y", "z"].map((n) => `d16-${n}-${randomUUID().slice(0, 6)}`);
    for (const id of ids) {
      const home = mkdtempSync(path.join(tmpdir(), "agetor-d16-"));
      homes.push(home);
      dbm.harnesses.insert({ id, kind: "claude-code", label: id, home, env: {} } as never);
    }
    const stack = await stacks.harnessStacks.create(input(ids, { label: "d16" }));
    dbm.harnesses.delete(ids[1]!);
    const after = (await stacks.harnessStacks.get(stack.id))!;
    expect(after.updatedAt).toBeGreaterThan(stack.updatedAt);
    expect(after.members.map((m) => m.harnessId)).toEqual([ids[0]!, ids[2]!]);
    await expect(stacks.harnessStacks.update(stack.id, { label: "stale", expectedUpdatedAt: stack.updatedAt })).rejects.toThrow(
      stacks.StackChangedError,
    );
    expect((await stacks.harnessStacks.get(stack.id))?.label).toBe("d16");
    await stacks.harnessStacks.delete(stack.id);
    dbm.harnesses.delete(ids[0]!);
    dbm.harnesses.delete(ids[2]!);
  });

  describe.skipIf(AGETOR_WINDOWS_SKIP)("finding 10: cloud credential keys without a provider selector", () => {
    const CLOUD = ["AWS_SECRET_ACCESS_KEY", "AWS_ACCESS_KEY_ID", "AWS_PROFILE", "GOOGLE_APPLICATION_CREDENTIALS"];
    const SELECTORS = ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"];
    const touched = new Map<string, string | undefined>();
    const setEnv = (key: string, value: string) => {
      if (!touched.has(key)) touched.set(key, process.env[key]);
      process.env[key] = value;
    };
    const home = () => {
      const h = mkdtempSync(path.join(tmpdir(), "agetor-f10-"));
      homes.push(h);
      return h;
    };
    beforeAll(() => {
      for (const key of [...CLOUD, ...SELECTORS]) touched.set(key, process.env[key]);
      for (const key of [...CLOUD, ...SELECTORS]) delete process.env[key];
      stacks.setLoginEvidenceDepsForTests({ keychainProbe: () => false });
    });
    afterAll(() => {
      stacks.setLoginEvidenceDepsForTests(null);
      for (const [key, value] of touched) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });

    for (const key of CLOUD) {
      test.skipIf(AGETOR_WINDOWS_SKIP)(`${key} in the account's env map is not evidence; with CLAUDE_CODE_USE_BEDROCK it is unknown, never true`, () => {
        const h = home();
        const ev = (env: Record<string, string>) => stacks.loginEvidence({ kind: "claude-code", home: h, env } as never);
        expect(ev({ [key]: "v" })).toBe(false);
        expect(ev({ [key]: "v", CLAUDE_CODE_USE_BEDROCK: "1" })).toBeNull();
        expect(ev({ [key]: "v", CLAUDE_CODE_USE_VERTEX: "1" })).toBeNull();
      });

      test.skipIf(AGETOR_WINDOWS_SKIP)(`${key} in Agetor's own process env is not evidence either (and unknown under a selector)`, () => {
        const h = home();
        const acct = { kind: "claude-code", home: h, env: {} } as never;
        try {
          setEnv(key, "v");
          expect(stacks.loginEvidence(acct)).toBe(false);
          setEnv("CLAUDE_CODE_USE_BEDROCK", "1");
          expect(stacks.loginEvidence(acct)).toBeNull();
        } finally {
          for (const k of [key, "CLAUDE_CODE_USE_BEDROCK"]) delete process.env[k];
        }
      });
    }

    test.skipIf(AGETOR_WINDOWS_SKIP)("the same keys in settings.json env follow the same rule", () => {
      const h = home();
      writeFileSync(path.join(h, "settings.json"), JSON.stringify({ env: { AWS_SECRET_ACCESS_KEY: "v" } }));
      expect(stacks.loginEvidence({ kind: "claude-code", home: h, env: {} } as never)).toBe(false);
      writeFileSync(
        path.join(h, "settings.json"),
        JSON.stringify({ env: { AWS_SECRET_ACCESS_KEY: "v", CLAUDE_CODE_USE_BEDROCK: "1" } }),
      );
      expect(stacks.loginEvidence({ kind: "claude-code", home: h, env: {} } as never)).toBeNull();
    });
  });
});
