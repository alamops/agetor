// POSIX-only test suite (shell/tmux/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect } from "bun:test";
import { mkdtempSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureCore, stopDaemon } from "./daemon/supervisor.ts";
import { AgetorClient, ApiError } from "./api-client.ts";
import { cmdConfig } from "./commands/config.ts";
import { cmdEdit } from "./commands/manage.ts";
import { coreCredsPath } from "../bun/core-creds.ts";
import { DEFAULT_MODEL } from "../shared/types.ts";

async function withClient(
  port: number,
  fn: (client: AgetorClient, dir: string) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-mg-"));
  const core = await ensureCore({ dataDir: dir, port });
  try {
    await fn(new AgetorClient(core), dir);
  } finally {
    await stopDaemon(dir);
    for (let i = 0; i < 30 && existsSync(coreCredsPath(dir)); i++) {
      await Bun.sleep(100);
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

test.skipIf(AGETOR_WINDOWS_SKIP)("projects add/list/remove round-trip + listBranches returns BranchInfo[]", async () => {
  await withClient(4496, async (client) => {
    const repo = mkdtempSync(path.join(tmpdir(), "agetor-repo-"));
    Bun.spawnSync(["git", "init", "-q", repo]);
    Bun.spawnSync([
      "git", "-C", repo, "-c", "user.email=t@t", "-c", "user.name=t",
      "commit", "--allow-empty", "-q", "-m", "init",
    ]);

    expect(await client.listProjects()).toHaveLength(0);
    const p = await client.addProject(repo, "Repo");
    expect(p.path).toBe(repo);
    expect(p.name).toBe("Repo");
    expect(await client.listProjects()).toHaveLength(1);

    const branches = await client.listBranches(repo);
    expect(Array.isArray(branches)).toBe(true);
    // Robust to the default branch name (main/master): there is a current one.
    const current = branches.find((b) => b.current);
    expect(current).toBeDefined();
    expect(typeof current!.name).toBe("string");

    await client.removeProject(repo);
    expect(await client.listProjects()).toHaveLength(0);
    rmSync(repo, { recursive: true, force: true });
  });
}, 30_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("harness create/patch/enable/disable/delete + guard paths + {harnesses,statuses} shape", async () => {
  await withClient(4497, async (client) => {
    const listed = await client.listHarnesses();
    expect(Array.isArray(listed.harnesses)).toBe(true);
    expect(Array.isArray(listed.statuses)).toBe(true);
    expect(listed.harnesses.some((h) => h.id === "claude-code" && h.isBuiltin)).toBe(true);

    const created = await client.createHarness({
      id: "alias1",
      kind: "claude-code",
      label: "Alias One",
    });
    expect(created.id).toBe("alias1");
    expect(created.isBuiltin).toBe(false);
    expect(created.label).toBe("Alias One");

    expect((await client.patchHarness("alias1", { label: "Renamed" })).label).toBe("Renamed");
    expect((await client.patchHarness("alias1", { enabled: false })).enabled).toBe(false);
    expect((await client.patchHarness("alias1", { enabled: true })).enabled).toBe(true);

    // Codex is now an opt-in harness — main removed the old "coming soon" 400
    // lock (see server-auth.test.ts), so creating a codex alias succeeds.
    const cx = await client.createHarness({ id: "cx", kind: "codex", label: "X" });
    expect(cx.id).toBe("cx");
    expect(cx.isBuiltin).toBe(false);
    await client.deleteHarness("cx");

    // Guard: built-ins can't be deleted.
    let builtinErr: unknown;
    try {
      await client.deleteHarness("claude-code");
    } catch (e) {
      builtinErr = e;
    }
    expect(builtinErr).toBeInstanceOf(ApiError);

    await client.deleteHarness("alias1");
    expect((await client.listHarnesses()).harnesses.some((h) => h.id === "alias1")).toBe(false);
  });
}, 30_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("preferences round-trip (get / set) via the client", async () => {
  await withClient(4500, async (client) => {
    expect(await client.getPreferences()).toEqual({});
    await client.setPreference("defaultHarness", "claude-code");
    await client.setPreference("lastModel:claude-code", "opus-4.7");
    const prefs = await client.getPreferences();
    expect(prefs.defaultHarness).toBe("claude-code");
    expect(prefs["lastModel:claude-code"]).toBe("opus-4.7"); // ':' in the key survives the round-trip
  });
}, 30_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdConfig sets a preference via the command (set path)", async () => {
  await withClient(4532, async (client, dir) => {
    await cmdConfig(["mykey", "my value"], { json: true, plain: true, noDaemon: false, dataDir: dir });
    expect((await client.getPreferences()).mykey).toBe("my value");
  });
}, 30_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdConfig on archivedHistoryRetentionDays: an off-word is stored as off, garbage fails with the core's message", async () => {
  await withClient(4539, async (client, dir) => {
    const flags = { json: true, plain: true, noDaemon: false, dataDir: dir };
    await cmdConfig(["archivedHistoryRetentionDays", "0"], flags);
    expect((await client.getPreferences()).archivedHistoryRetentionDays).toBe("off");
    const err = await cmdConfig(["archivedHistoryRetentionDays", "thirty"], flags).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("1 to 3650");
    // Nothing stored by the refused write.
    expect((await client.getPreferences()).archivedHistoryRetentionDays).toBe("off");
  });
}, 30_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("agentDiscovery returns { commands, extensions } arrays", async () => {
  await withClient(4533, async (client) => {
    const repo = mkdtempSync(path.join(tmpdir(), "agetor-disc-"));
    const res = await client.agentDiscovery("claude-code", repo, null);
    expect(Array.isArray(res.commands)).toBe(true);
    expect(Array.isArray(res.extensions)).toBe(true);
    rmSync(repo, { recursive: true, force: true });
  });
}, 30_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("agentModels returns discovered model ids per kind", async () => {
  await withClient(4535, async (client) => {
    const models = await client.agentModels();
    expect(Array.isArray(models["claude-code"])).toBe(true);
    expect(Array.isArray(models["codex"])).toBe(true);
    // Server rows are `{id, label?}[]`, not bare strings — pin the shape
    // `agentModels()`'s corrected return type now declares.
    for (const kind of ["claude-code", "codex"]) {
      for (const row of models[kind] ?? []) {
        expect(typeof row.id).toBe("string");
      }
    }
  });
}, 30_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("harnessModels returns { ready, byHarness } keyed by enabled harness id", async () => {
  await withClient(4536, async (client) => {
    const res = await client.harnessModels();
    expect(typeof res.ready).toBe("boolean");
    expect(typeof res.byHarness).toBe("object");
    // Every enabled built-in harness should have a row (possibly an empty
    // discovered list) once the daemon exposes this route — plan
    // `fx-model-catalog-refresh.md` §3 D4/D6, server side landed in T6.
    for (const kind of Object.keys(res.byHarness)) {
      expect(Array.isArray(res.byHarness[kind])).toBe(true);
    }
  });
}, 30_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("rebuildEvents 404s for an unknown run id", async () => {
  await withClient(4534, async (client) => {
    let err: unknown;
    try {
      await client.rebuildEvents("no-such-run");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(404);
  });
}, 30_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("harness shell-env resolves the harness env (CLAUDE_CONFIG_DIR + custom env)", async () => {
  await withClient(4499, async (client) => {
    const home = mkdtempSync(path.join(tmpdir(), "agetor-hcfg-"));
    await client.createHarness({ id: "envalias", kind: "claude-code", label: "Env", home, env: { FOO: "bar" } });
    const shellEnv = await client.harnessShellEnv("envalias");
    expect(shellEnv.env.CLAUDE_CONFIG_DIR).toBe(home); // claude-code maps home → CLAUDE_CONFIG_DIR
    expect(shellEnv.env.FOO).toBe("bar");
    expect(shellEnv.launch).toBe("claude");
    expect(shellEnv.kind).toBe("claude-code");
    expect(shellEnv.binDir).toBeNull();
    rmSync(home, { recursive: true, force: true });
  });
}, 30_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitStatus reports uncommitted changes via { hasChanges }", async () => {
  await withClient(4498, async (client) => {
    const repo = mkdtempSync(path.join(tmpdir(), "agetor-gs-"));
    Bun.spawnSync(["git", "init", "-q", repo]);
    writeFileSync(path.join(repo, "a.txt"), "one\n");
    Bun.spawnSync(["git", "-C", repo, "add", "-A"]);
    Bun.spawnSync([
      "git", "-C", repo, "-c", "user.email=t@t", "-c", "user.name=t",
      "commit", "-q", "-m", "init",
    ]);

    const t = await client.createTask({
      title: "GS", prompt: "p", agent: "claude-code", isolation: "none", workdir: repo,
    });
    // isolation "none" never resolves a workdirRoot in createTask, so baseRef
    // stays null — confirm that assumption, since it's what pins the `ahead`
    // expectation below to 0 rather than a baseRef..HEAD comparison.
    expect(t.baseRef).toBeNull();

    const clean = await client.getGitStatus(t.id);
    expect(clean.hasChanges).toBe(false);
    expect(typeof clean.ahead).toBe("number");
    // No upstream configured and no baseRef to fall back to → getAheadCount's
    // third tier: a bare 0, not null (see worktree.ts).
    expect(clean.ahead).toBe(0);
    expect(clean.ignored).toBe(false);

    writeFileSync(path.join(repo, "a.txt"), "two\n"); // modify a tracked file
    const dirty = await client.getGitStatus(t.id);
    expect(dirty.hasChanges).toBe(true);
    // An uncommitted change doesn't add a commit, so ahead is unaffected.
    expect(dirty.ahead).toBe(0);

    await client.deleteTask(t.id);
    rmSync(repo, { recursive: true, force: true });
  });
}, 30_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitStatus: ignored short-circuit for a non-git workdir", async () => {
  await withClient(4536, async (client) => {
    const dir = mkdtempSync(path.join(tmpdir(), "agetor-gs-nogit-"));

    const t = await client.createTask({
      title: "GS-nogit", prompt: "p", agent: "claude-code", isolation: "none", workdir: dir,
    });
    expect(await client.getGitStatus(t.id)).toEqual({
      hasChanges: false, ahead: 0, ignored: true, hasUpstream: false, remoteSynced: false,
      branch: null, isDefaultBranch: false,
    });

    await client.deleteTask(t.id);
    rmSync(dir, { recursive: true, force: true });
  });
}, 30_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("getGitStatus: ahead reflects commits made after a pinned baseRef", async () => {
  await withClient(4537, async (client) => {
    const repo = mkdtempSync(path.join(tmpdir(), "agetor-gs-ahead-"));
    Bun.spawnSync(["git", "init", "-q", repo]);
    writeFileSync(path.join(repo, "a.txt"), "one\n");
    Bun.spawnSync(["git", "-C", repo, "add", "-A"]);
    Bun.spawnSync([
      "git", "-C", repo, "-c", "user.email=t@t", "-c", "user.name=t",
      "commit", "-q", "-m", "init",
    ]);

    // isolation "worktree" against a git repo pins baseRef to HEAD's sha at
    // create time, even though the worktree itself isn't materialized until
    // the task is started — dir = t.worktreePath ?? t.workdir falls back to
    // the repo itself, so a direct commit here is what getAheadCount compares
    // baseRef against (no upstream configured, so it's tier 2: baseRef..HEAD).
    const t = await client.createTask({
      title: "GS-ahead", prompt: "p", agent: "claude-code", isolation: "worktree", workdir: repo,
    });
    expect(typeof t.baseRef).toBe("string");
    expect((await client.getGitStatus(t.id)).ahead).toBe(0);

    writeFileSync(path.join(repo, "b.txt"), "two\n");
    Bun.spawnSync(["git", "-C", repo, "add", "-A"]);
    Bun.spawnSync([
      "git", "-C", repo, "-c", "user.email=t@t", "-c", "user.name=t",
      "commit", "-q", "-m", "second",
    ]);

    const status = await client.getGitStatus(t.id);
    expect(status.ahead).toBe(1);
    expect(status.hasChanges).toBe(false);

    await client.deleteTask(t.id);
    rmSync(repo, { recursive: true, force: true });
  });
}, 30_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdEdit: the server's 'bound to agent' 409 is reworded to 'profile' at the CLI boundary", async () => {
  await withClient(4538, async (client, dir) => {
    const workdir = mkdtempSync(path.join(tmpdir(), "agetor-mg-profile-"));

    const profile = await client.createAgentProfile({
      name: "P1",
      harness: "claude-code",
      model: DEFAULT_MODEL["claude-code"],
      effort: null,
      mode: null,
      speed: "off",
      maxMode: false,
      instructions: "",
      skills: [],
    });

    const t = await client.createTask({
      title: "Bound", prompt: "p", isolation: "none", workdir, agentProfileId: profile.id,
    });
    expect(t.agentProfileId).toBe(profile.id);

    // The server's own 409 message says "agent" (its vocabulary: "agent" =
    // harness there) — the CLI's own decision is "agent" = harness,
    // "profile" = agent profile, so cmdEdit rewrites the message rather than
    // letting the server's wording leak through.
    let threw: unknown;
    try {
      await cmdEdit([t.id, "--model", "sonnet-5"], { dataDir: dir, json: false, plain: true, noDaemon: false });
    } catch (err) {
      threw = err;
    }
    expect(threw).toBeInstanceOf(Error);
    expect((threw as Error).message).not.toContain("bound to agent");
    expect((threw as Error).message).toBe(
      `task is bound to profile "P1" — detach it first (agetor edit ${t.id.slice(0, 8)} --detach-profile)`,
    );

    // Combined with --detach-profile the edit should succeed — detach runs
    // first, unlocking the bound fields before the rest of the patch.
    await cmdEdit([t.id, "--detach-profile", "--title", "Bound (detached)"], {
      dataDir: dir, json: false, plain: true, noDaemon: false,
    });
    const after = await client.getTask(t.id);
    expect(after.agentProfileId).toBeNull();
    expect(after.title).toBe("Bound (detached)");

    await client.deleteAgentProfile(profile.id);
    await client.deleteTask(t.id);
    rmSync(workdir, { recursive: true, force: true });
  });
}, 30_000);

// docs/plans/fx-0.0.14-and-cursor-updates.md §3.1 "CLI alias": `--speed`
// and its `--fast`/`--no-fast` aliases, the later flag winning.

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdEdit: an invalid --speed is a usage error before any client is created", async () => {
  // A throwaway dataDir, an unused port and --no-daemon: reaching getClient
  // could only fail with "no core", never touch a real one — so a rejection
  // naming the tiers proves the parse failed first.
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-mg-speed-bad-"));
  const f = { dataDir: dir, port: 4542, json: false, plain: true, noDaemon: true };
  try {
    await expect(cmdEdit(["abcd1234", "--speed", "warp"], f)).rejects.toThrow(
      "'--speed' must be one of off, fast, ultrafast (got 'warp')",
    );
    await expect(cmdEdit(["abcd1234", "--speed"], f)).rejects.toThrow("'--speed' needs a value");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdEdit: --speed / --fast / --no-fast patch the task's speed, the later flag winning", async () => {
  await withClient(4541, async (client, dir) => {
    const workdir = mkdtempSync(path.join(tmpdir(), "agetor-mg-speed-"));
    const t = await client.createTask({ title: "Speedy", prompt: "p", isolation: "none", workdir, agent: "fx" });
    expect(t.speed).toBe("off");
    const f = { dataDir: dir, json: false, plain: true, noDaemon: false };

    await cmdEdit([t.id, "--speed", "ultrafast"], f);
    expect((await client.getTask(t.id)).speed).toBe("ultrafast");

    await cmdEdit([t.id, "--no-fast"], f);
    expect((await client.getTask(t.id)).speed).toBe("off");

    await cmdEdit([t.id, "--fast"], f);
    const fast = await client.getTask(t.id);
    expect(fast.speed).toBe("fast");
    // Responses still carry the derived legacy field for older clients.
    expect(fast.fast).toBe(true);

    await cmdEdit([t.id, "--fast", "--speed", "ultrafast"], f);
    expect((await client.getTask(t.id)).speed).toBe("ultrafast");

    await cmdEdit([t.id, "--speed", "ultrafast", "--no-fast"], f);
    expect((await client.getTask(t.id)).speed).toBe("off");

    await client.deleteTask(t.id);
    rmSync(workdir, { recursive: true, force: true });
  });
}, 30_000);

// `agetor edit --opencode-server` is retired: still validated, never sent, and
// one stderr line says why (docs/plans/opencode-server-driver.md T10).

/** Run `fn` with stderr captured, restoring the real writer afterwards. */
async function captureStderr<T>(fn: () => Promise<T>): Promise<{ result: T; stderr: string }> {
  const real = process.stderr.write.bind(process.stderr);
  let stderr = "";
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
    return true;
  }) as typeof process.stderr.write;
  try {
    return { result: await fn(), stderr };
  } finally {
    process.stderr.write = real;
  }
}

const OPENCODE_SERVER_NOTICE = "--opencode-server is no longer used: OpenCode 2 tasks run on an agetor-managed server";

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdEdit: an invalid --opencode-server is a usage error before any client is created", async () => {
  // Same no-core setup as the --speed case above.
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-mg-ocserver-bad-"));
  const f = { dataDir: dir, port: 4544, json: false, plain: true, noDaemon: true };
  try {
    await expect(cmdEdit(["abcd1234", "--opencode-server", "private"], f)).rejects.toThrow(
      "'--opencode-server' must be one of shared, standalone (got 'private')",
    );
    await expect(cmdEdit(["abcd1234", "--opencode-server", "Standalone"], f)).rejects.toThrow(
      "(got 'Standalone')",
    );
    await expect(cmdEdit(["abcd1234", "--opencode-server"], f)).rejects.toThrow("'--opencode-server' needs a value");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdEdit: --opencode-server alone resolves the ref, then succeeds with the notice and changes nothing", async () => {
  await withClient(4508, async (client, dir) => {
    const workdir = mkdtempSync(path.join(tmpdir(), "agetor-mg-ocserver-only-"));
    const t = await client.createTask({ title: "OpenCode", prompt: "p", isolation: "none", workdir, agent: "opencode" });
    const f = { dataDir: dir, json: false, plain: true, noDaemon: false };
    const { stderr } = await captureStderr(() => cmdEdit([t.id, "--opencode-server", "standalone"], f));
    expect(stderr.split("\n").filter((l) => l.includes(OPENCODE_SERVER_NOTICE)).length).toBe(1);
    const after = await client.getTask(t.id);
    expect(after.title).toBe("OpenCode");
    expect(after.opencodeServer).toBe(t.opencodeServer);
    await client.deleteTask(t.id);
    rmSync(workdir, { recursive: true, force: true });
  });
}, 30_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdEdit: --opencode-server alone with a typo'd ref is still an error and prints no notice", async () => {
  await withClient(4509, async (_client, dir) => {
    const f = { dataDir: dir, json: false, plain: true, noDaemon: false };
    let thrown: unknown = null;
    const { stderr } = await captureStderr(async () => {
      try {
        await cmdEdit(["zzzzzzzz", "--opencode-server", "standalone"], f);
      } catch (err) {
        thrown = err;
      }
    });
    expect((thrown as Error).message).toContain('no task matches "zzzzzzzz"');
    expect(stderr).not.toContain(OPENCODE_SERVER_NOTICE);
  });
}, 30_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("cmdEdit: --opencode-server next to another flag warns and patches only the other flag", async () => {
  await withClient(4543, async (client, dir) => {
    const workdir = mkdtempSync(path.join(tmpdir(), "agetor-mg-ocserver-"));
    const t = await client.createTask({ title: "OpenCode", prompt: "p", isolation: "none", workdir, agent: "opencode" });
    const f = { dataDir: dir, json: false, plain: true, noDaemon: false };

    const { stderr } = await captureStderr(() =>
      cmdEdit([t.id, "--opencode-server", "standalone", "--title", "OpenCode (renamed)"], f),
    );
    expect(stderr).toContain(OPENCODE_SERVER_NOTICE);
    const after = await client.getTask(t.id);
    expect(after.title).toBe("OpenCode (renamed)");
    // The stored option did not move: the value never reached the core.
    expect(after.opencodeServer).toBe(t.opencodeServer);

    await client.deleteTask(t.id);
    rmSync(workdir, { recursive: true, force: true });
  });
}, 30_000);
