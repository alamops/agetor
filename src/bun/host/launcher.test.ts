// The launcher (docs/plans/agent-host-claude-sdk.md §7.1, §3.2, §3.5, P3, T21 acceptance): the only
// function that starts a host; the files and the spawn it makes (through a spy, with a scripted log);
// a real host started by it; the per-task lock; and the end-to-end case where the launching process is
// killed with SIGKILL and a new client replays the same records from record 1.

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { snapshotTestEnv, rmTestRoot } from "../test-data-dir.ts";
import { rejectionMessage, rejectionOf } from "../rejection-test-util.ts";

const ROOT = mkdtempSync(path.join(tmpdir(), "lnc-"));
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");

const { coreSpawn, childEnv } = await import("../core-spawn.ts");
const { HostClient } = await import("./client.ts");
const { HostCommandNotFoundError, HostLaunchRefusedError, LAUNCH_WAIT_MS, launchHost, pruneStaleHostRuntimes } = await import("./launcher.ts");
const { openHostLog } = await import("./log.ts");
const { hostPaths } = await import("./paths.ts");
const { systemProcessTable } = await import("./process-tree.ts");
const { hostLiveness } = await import("./registry.ts");
const { fakeAgentArgv, makeDataDir, newId, pidAlive, readRecords, readState, waitUntil } = await import("./host-test-util.ts");
type HostRecord = import("./protocol.ts").HostRecord;
type HostLaunch = import("./protocol.ts").HostLaunch;
type HostState = import("./protocol.ts").HostState;
type LaunchHostOptions = import("./launcher.ts").LaunchHostOptions;

const dirs: string[] = [ROOT];
const pids: number[] = [];
afterAll(() => {
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
  for (const d of dirs) {
    if (d === ROOT) rmTestRoot(ROOT, path.join(ROOT, "data"));
    else rmSync(d, { recursive: true, force: true });
  }
  restoreEnv();
});

const FAST_ENV = { AGETOR_HOST_STATE_CHECK_MS: "600000", AGETOR_HOST_TERM_WAIT_MS: "500", AGETOR_HOST_PIPE_DRAIN_MS: "500", AGETOR_HOST_EXIT_FLUSH_MS: "500" };
const unixOnly = process.platform === "win32";
const T0 = "2026-01-01T00:00:00Z";

function baseOptions(dd: string, over: Partial<LaunchHostOptions> = {}): LaunchHostOptions {
  return {
    dataDir: dd,
    mode: "server",
    taskId: "task-1",
    runId: "run-1",
    argv: fakeAgentArgv("sleep"),
    cwd: dd,
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
    driver: { v: 1 },
    idleMs: null,
    hostEnv: { ...FAST_ENV, AGETOR_HOST_TMP_BASE: dd },
    ...over,
  };
}

interface SpawnCall {
  argv: string[];
  opts: Record<string, unknown>;
  /** What was on disk at the moment of the spawn. */
  launchText: string | null;
  launchMode: number | null;
  dirMode: number | null;
  id: string;
}

/** A spawn that starts nothing: it notes what the launcher did and lets the test script the host's log. */
function spy(dd: string, script: (call: SpawnCall) => void | Promise<void> = () => {}, exit?: Promise<number>) {
  const calls: SpawnCall[] = [];
  const fn = ((argv: string[], opts: Record<string, unknown>) => {
    const id = argv[argv.indexOf("--id") + 1]!;
    const p = hostPaths(dd, id);
    let launchText: string | null = null;
    let launchMode: number | null = null;
    try {
      launchText = readFileSync(p.launch, "utf8");
      launchMode = statSync(p.launch).mode & 0o777;
    } catch {
      /* no launch file */
    }
    const call: SpawnCall = { argv, opts, launchText, launchMode, dirMode: statSync(p.dir).mode & 0o777, id };
    calls.push(call);
    void Promise.resolve(script(call));
    return { pid: 2_147_000_000 + calls.length, unref() {}, exited: exit ?? new Promise<number>(() => {}) };
  }) as unknown as NonNullable<LaunchHostOptions["spawn"]>;
  return { fn, calls };
}

function writeRecords(dd: string, id: string, recs: Array<Record<string, unknown>>): void {
  const log = openHostLog(hostPaths(dd, id).log);
  try {
    for (const r of recs) log.append(r as never);
  } finally {
    log.close();
  }
}

const agentId = { pid: 31_000, start: T0, cmd: "agent" };

describe("§7.1: launchHost is the only function that starts a host", () => {
  const SRC = path.resolve(import.meta.dir, "..", "..");

  function sources(dir: string): string[] {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) {
        if (name === "node_modules" || name === "fixtures") continue;
        out.push(...sources(full));
      } else if (name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith("-test-util.ts") && !name.endsWith(".d.ts")) {
        out.push(full);
      }
    }
    return out;
  }

  function code(file: string): string {
    return readFileSync(file, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
      .split("\n")
      .map((l) => (/^\s*\/\//.test(l) ? "" : l.replace(/\s\/\/ .*$/, "")))
      .join("\n");
  }

  test("no other file under src/ both names the host program and spawns", () => {
    const names = /host\/main|__agent-host|AGENT_HOST_SUBCOMMAND|AGENT_HOST_BUNDLE|agent-host\.js|resolveHostCommand|prepareHostRuntime|\bHOST_MAIN\b/;
    const spawns = /\bcoreSpawn\b|Bun\.spawn|spawnSync|child_process|\bexecFile\b|\bBun\.\$/;
    const both = sources(SRC)
      .filter((f) => {
        const c = code(f);
        return names.test(c) && spawns.test(c);
      })
      .map((f) => path.relative(SRC, f));
    // The launcher is found, so the scan sees real code. The other one starts the short `ext-session` child, checked below.
    expect(both.sort()).toEqual([path.join("bun", "claude-ext", "session.ts"), path.join("bun", "host", "launcher.ts")]);
  });

  test("only the launcher calls prepareHostRuntime, and resolveHostCommand has two others: the `usage` child (P12) and the extensions manager's `ext-session` child, which start no host", () => {
    const callers = (name: string): string[] =>
      sources(SRC)
        .filter((f) => new RegExp(`\\b${name}\\s*\\(`).test(code(f)))
        .map((f) => path.relative(SRC, f))
        .sort();
    // entry.ts and runtime-copy.ts define them
    expect(callers("prepareHostRuntime")).toEqual([path.join("bun", "host", "launcher.ts"), path.join("bun", "host", "runtime-copy.ts")]);
    expect(callers("resolveHostCommand")).toEqual([
      path.join("bun", "claude-ext", "session.ts"),
      path.join("bun", "host", "entry.ts"),
      path.join("bun", "host", "launcher.ts"),
      path.join("bun", "usage", "claude-usage.ts"),
    ]);
    // these children get no launch file and no state, and have no key: they are not hosts, and end with the core's pipe
    for (const [file, mode] of [["usage/claude-usage.ts", "usage"], ["claude-ext/session.ts", "ext-session"]] as const) {
      const child = code(path.join(SRC, "bun", file));
      expect(/\.launch\b|hostPaths|HostLaunch\b|randomBytes|detached/.test(child)).toBe(false);
      expect(child).toMatch(new RegExp(`args: \\["${mode}"`));
    }
  });
});

describe("what launchHost writes and spawns", () => {
  test.skipIf(unixOnly)("writes <id>.launch (0600, in a 0700 folder) and calls coreSpawn detached, windowsHide, cwd in the data folder, with the host's environment scrubbed", async () => {
    const dd = mkdtempSync(path.join(tmpdir(), "lw-"));
    dirs.push(dd);
    const prev = { token: process.env.AGETOR_API_TOKEN, by: process.env.AGETOR_LAUNCHED_BY, item: process.env.AGETOR_LOGIN_ITEM_LABEL, keep: process.env.LAUNCH_TEST_KEEP };
    process.env.AGETOR_API_TOKEN = "master-secret-token";
    process.env.AGETOR_LAUNCHED_BY = "login-item";
    process.env.AGETOR_LOGIN_ITEM_LABEL = "label";
    process.env.LAUNCH_TEST_KEEP = "kept";
    try {
      const s = spy(dd, (c) => writeRecords(dd, c.id, [{ k: "starting" }, { k: "launched", agent: agentId }]));
      const claude = { v: 1, permissionMode: "default" } as unknown as HostLaunch["claude"];
      const r = await launchHost(
        baseOptions(dd, {
          spawn: s.fn,
          taskId: "task-9",
          runId: "run-9",
          mode: "claude-sdk",
          argv: ["/usr/bin/agent", "--flag"],
          cwd: "/work/repo",
          env: { PATH: "/bin", FOO: "bar", AGETOR_API_TOKEN: "leak", GONE: undefined },
          first: { msg: "q-1", text: "do the thing" },
          driver: { v: 2, model: "m" },
          claude,
          idleMs: 30_000,
          hostEnv: { EXTRA_HOST_VAR: "1" },
        }),
      );
      expect(r).toMatchObject({ outcome: "launched", agent: agentId });
      expect(s.calls).toHaveLength(1);
      const call = s.calls[0]!;
      // the files
      expect(call.launchMode).toBe(0o600);
      expect(call.dirMode).toBe(0o700);
      const launch = JSON.parse(call.launchText!) as HostLaunch;
      expect(launch).toMatchObject({
        v: 1,
        id: r.id,
        mode: "claude-sdk",
        taskId: "task-9",
        runId: "run-9",
        argv: ["/usr/bin/agent", "--flag"],
        cwd: "/work/repo",
        env: { PATH: "/bin", FOO: "bar" },
        first: { msg: "q-1", text: "do the thing" },
        driver: { v: 2, model: "m" },
        claude: { v: 1, permissionMode: "default" },
        idleMs: 30_000,
        disclaim: { on: false, bin: null }, // no helper under `bun test` (and none in the compiled CLI, F29)
      });
      expect(launch.env).not.toHaveProperty("AGETOR_API_TOKEN");
      expect(launch.env).not.toHaveProperty("GONE");
      expect(launch.key).toMatch(/^[0-9a-f]{64}$/);
      // the spawn
      expect(call.opts).toMatchObject({ detached: true, windowsHide: true, cwd: dd, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      expect(call.argv.slice(-4)).toEqual(["--data-dir", dd, "--id", r.id]);
      expect(call.argv.join(" ")).not.toContain(launch.key); // the key is never in argv (so never in ps)
      const env = call.opts.env as Record<string, string | undefined>;
      expect(env.AGETOR_API_TOKEN).toBeUndefined();
      expect(env.AGETOR_LAUNCHED_BY).toBeUndefined();
      expect(env.AGETOR_LOGIN_ITEM_LABEL).toBeUndefined();
      expect(env.LAUNCH_TEST_KEEP).toBe("kept"); // the rest of the core's environment is kept
      expect(env.EXTRA_HOST_VAR).toBe("1");
      expect(Object.values(env).some((v) => v === launch.key)).toBe(false);
      expect(path.resolve(call.opts.cwd as string)).toBe(dd);
    } finally {
      for (const [k, v] of Object.entries({ AGETOR_API_TOKEN: prev.token, AGETOR_LAUNCHED_BY: prev.by, AGETOR_LOGIN_ITEM_LABEL: prev.item, LAUNCH_TEST_KEEP: prev.keep })) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test.skipIf(process.platform !== "darwin")("with the disclaim helper in use, the launch file carries its resolved absolute path", async () => {
    const dd = makeDataDir("ld-");
    dirs.push(dd);
    const helper = path.join(dd, "disclaim-stub");
    writeFileSync(helper, "#!/bin/sh\n", { mode: 0o755 });
    const prev = process.env.AGETOR_DISCLAIM_BIN;
    process.env.AGETOR_DISCLAIM_BIN = path.relative(process.cwd(), helper); // a relative override is made absolute
    try {
      const s = spy(dd, (c) => writeRecords(dd, c.id, [{ k: "launched", agent: agentId }]));
      await launchHost(baseOptions(dd, { spawn: s.fn }));
      const launch = JSON.parse(s.calls[0]!.launchText!) as HostLaunch;
      expect(launch.disclaim).toEqual({ on: true, bin: helper });
    } finally {
      if (prev === undefined) delete process.env.AGETOR_DISCLAIM_BIN;
      else process.env.AGETOR_DISCLAIM_BIN = prev;
    }
  });

  test.skipIf(unixOnly)("a hosts folder that is a link is refused and nothing is written through it", async () => {
    const dd = mkdtempSync(path.join(tmpdir(), "ll-"));
    dirs.push(dd);
    const elsewhere = mkdtempSync(path.join(tmpdir(), "lt-"));
    dirs.push(elsewhere);
    symlinkSync(elsewhere, path.join(dd, "hosts"));
    const s = spy(dd);
    expect(await rejectionMessage(launchHost(baseOptions(dd, { spawn: s.fn })))).toMatch(/not a real directory/);
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(s.calls).toHaveLength(0);
  });

  test.skipIf(unixOnly)("an existing hosts folder with loose permissions is tightened to 0700", async () => {
    const dd = mkdtempSync(path.join(tmpdir(), "lm-"));
    dirs.push(dd);
    mkdirSync(path.join(dd, "hosts"), { mode: 0o755 });
    const s = spy(dd, (c) => writeRecords(dd, c.id, [{ k: "launched", agent: agentId }]));
    await launchHost(baseOptions(dd, { spawn: s.fn }));
    expect(s.calls[0]!.dirMode).toBe(0o700);
  });

  test("a spawn that throws leaves no .launch behind and releases the task", async () => {
    const dd = makeDataDir("lt-");
    dirs.push(dd);
    const boom = (() => {
      throw new Error("ENOENT: no such file or directory, posix_spawn");
    }) as unknown as NonNullable<LaunchHostOptions["spawn"]>;
    expect(await rejectionMessage(launchHost(baseOptions(dd, { spawn: boom })))).toMatch(/ENOENT/);
    expect(readdirSync(path.join(dd, "hosts"))).toEqual([]);
    const s = spy(dd, (c) => writeRecords(dd, c.id, [{ k: "launched", agent: agentId }]));
    expect((await launchHost(baseOptions(dd, { spawn: s.fn }))).outcome).toBe("launched");
  });

  test("with no override the host is the source main.ts run by the running bun (off Windows nothing is copied)", async () => {
    const dd = makeDataDir("lwin-");
    dirs.push(dd);
    const s = spy(dd, (c) => writeRecords(dd, c.id, [{ k: "launched", agent: agentId }]));
    await launchHost(baseOptions(dd, { spawn: s.fn, platform: "linux" }));
    expect(s.calls[0]!.argv[0]).toBe(process.execPath);
    expect(s.calls[0]!.argv).toContain(path.join(import.meta.dir, "main.ts"));
  });
});

describe("what launchHost reports", () => {
  test("a `launched` record -> launched; a `fail` record -> failed, and the unread .launch is removed", async () => {
    const dd = makeDataDir("lo-");
    dirs.push(dd);
    const ok = spy(dd, (c) => writeRecords(dd, c.id, [{ k: "starting" }, { k: "launched", agent: agentId }]));
    expect(await launchHost(baseOptions(dd, { taskId: null, spawn: ok.fn }))).toMatchObject({ outcome: "launched", agent: agentId });
    const bad = spy(dd, (c) => writeRecords(dd, c.id, [{ k: "fail", message: "no such program" }]));
    const r = await launchHost(baseOptions(dd, { taskId: null, spawn: bad.fn }));
    expect(r).toMatchObject({ outcome: "failed", message: "no such program" });
    expect(existsSync(hostPaths(dd, r.id).launch)).toBe(false);
  });

  test("15 s is the wait, and after it the host is unknown, never failed", async () => {
    expect(LAUNCH_WAIT_MS).toBe(15_000);
    const dd = makeDataDir("lu-");
    dirs.push(dd);
    const s = spy(dd); // a host that is slow: nothing in its log yet
    const started = Date.now();
    const r = await launchHost(baseOptions(dd, { spawn: s.fn, launchWaitMs: 400, pollMs: 40 }));
    expect(r.outcome).toBe("unknown");
    expect(Date.now() - started).toBeGreaterThanOrEqual(380);
    expect(existsSync(hostPaths(dd, r.id).launch)).toBe(true); // it may still be read: not removed
    expect(await hostLiveness(dd, r.id, { table: { read: async () => null, list: async () => [], signal() {}, async killTree() {} } })).toMatchObject({ kind: "unknown", reason: "starting" });
    // and the same host's `launched` record, written late, is seen by the registry's reader and a later launch is still refused
    expect(await rejectionOf(launchHost(baseOptions(dd, { spawn: s.fn, launchWaitMs: 100 })))).toMatchObject({ reason: "host-unverified" });
  });

  test("the host process ending before it wrote anything is a failure, with its exit code", async () => {
    const dd = makeDataDir("le-");
    dirs.push(dd);
    const s = spy(dd, () => {}, Promise.resolve(3));
    const r = await launchHost(baseOptions(dd, { spawn: s.fn, launchWaitMs: 5000, pollMs: 20 }));
    expect(r).toMatchObject({ outcome: "failed" });
    expect((r as { message: string }).message).toContain("code 3");
    expect(existsSync(hostPaths(dd, r.id).launch)).toBe(false);
  });

  test("a failed Windows runtime copy fails the launch with its message, before anything is written or spawned", async () => {
    const dd = makeDataDir("lcp-");
    dirs.push(dd);
    const s = spy(dd);
    const r = await launchHost(
      baseOptions(dd, {
        spawn: s.fn,
        hostCommand: undefined,
        platform: "win32",
        hostCommandOptions: { execPath: path.join(dd, "no-such-runtime.exe"), exists: () => true, mainPath: "/x/main.js", moduleDir: import.meta.dir },
      }),
    );
    expect(r).toMatchObject({ outcome: "failed", pid: null });
    expect((r as { message: string }).message).toContain("copying its runtime");
    expect(s.calls).toHaveLength(0);
    expect(readdirSync(path.join(dd, "hosts"))).toEqual([]);
  });

  test("Q8: a Windows launch of the bundled host runs both the runtime and the script from the copy folder, never from the app folder", async () => {
    const dd = makeDataDir("lq8-");
    dirs.push(dd);
    const app = path.join(dd, "app");
    mkdirSync(app, { recursive: true });
    writeFileSync(path.join(app, "bun.exe"), Buffer.alloc(500, 1));
    writeFileSync(path.join(app, "agent-host.js"), "// the host bundle\n");
    const s = spy(dd, (c) => writeRecords(dd, c.id, [{ k: "launched", agent: agentId }]));
    const r = await launchHost(
      baseOptions(dd, {
        spawn: s.fn,
        hostCommand: undefined,
        platform: "win32",
        buildId: "b-q8",
        hostCommandOptions: { execPath: path.join(app, "bun.exe"), mainPath: "/x/main.js", moduleDir: app },
      }),
    );
    expect(r.outcome).toBe("launched");
    const argv = s.calls[0]!.argv;
    const runtimeRoot = path.join(dd, "host-runtime");
    expect(argv[0]!.startsWith(runtimeRoot)).toBe(true);
    expect(argv[1]!.startsWith(runtimeRoot)).toBe(true);
    expect(path.dirname(argv[1]!)).toBe(path.dirname(argv[0]!));
    expect(path.basename(argv[1]!)).toBe("agent-host.js");
    expect(readFileSync(argv[1]!, "utf8")).toBe("// the host bundle\n");
  });

  test("a missing host program throws before anything is written or spawned, and the task is released", async () => {
    const dd = makeDataDir("lm2-");
    dirs.push(dd);
    const s = spy(dd, (c) => writeRecords(dd, c.id, [{ k: "launched", agent: agentId }]));
    const options = baseOptions(dd, {
      spawn: s.fn,
      hostCommandOptions: { exists: () => false, execPath: "/nowhere/bun", mainPath: "/nowhere/main.js", moduleDir: "/nowhere" },
    });
    expect(await rejectionOf(launchHost(options))).toBeInstanceOf(HostCommandNotFoundError);
    expect(s.calls).toHaveLength(0);
    expect(readdirSync(path.join(dd, "hosts"))).toEqual([]);
    // positive control: the same task launches once the program is findable
    expect((await launchHost(baseOptions(dd, { spawn: s.fn }))).outcome).toBe("launched");
  });
});

/** Claude options as the launcher passes them on: it reads nothing in them. */
const CLAUDE = { settings: { disabledMcpjsonServers: ["acme"] } } as unknown as NonNullable<HostLaunch["claude"]>;

describe("one agent per conversation (§7.1)", () => {
  test("two launches for one task at once: one runs, the other is refused as in progress", async () => {
    const dd = makeDataDir("lc-");
    dirs.push(dd);
    const s = spy(dd, (c) => writeRecords(dd, c.id, [{ k: "launched", agent: agentId }]));
    const both = await Promise.allSettled([launchHost(baseOptions(dd, { spawn: s.fn })), launchHost(baseOptions(dd, { spawn: s.fn }))]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const refused = both.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(refused.reason).toBeInstanceOf(HostLaunchRefusedError);
    expect(refused.reason).toMatchObject({ reason: "launch-in-progress" });
    expect(s.calls).toHaveLength(1);
  });

  test("two tasks launch side by side; a task with no id is not locked", async () => {
    const dd = makeDataDir("lc2-");
    dirs.push(dd);
    const s = spy(dd, (c) => writeRecords(dd, c.id, [{ k: "launched", agent: agentId }]));
    const results = await Promise.all([
      launchHost(baseOptions(dd, { spawn: s.fn, taskId: "a" })),
      launchHost(baseOptions(dd, { spawn: s.fn, taskId: "b" })),
      launchHost(baseOptions(dd, { spawn: s.fn, taskId: null })),
      launchHost(baseOptions(dd, { spawn: s.fn, taskId: null })),
    ]);
    expect(results.every((r) => r.outcome === "launched")).toBe(true);
  });

  test.skipIf(unixOnly)("a task with a live host is refused (and the refusal releases the lock); another task is not affected", async () => {
    const dd = makeDataDir("lal-");
    dirs.push(dd);
    const first = await launchHost(baseOptions(dd, { taskId: "live-task" }));
    expect(first.outcome).toBe("launched");
    pids.push(first.pid!);
    if (first.outcome === "launched") pids.push(first.agent.pid);
    let asked = 0;
    const claude = async (): Promise<typeof CLAUDE> => {
      asked += 1;
      return CLAUDE;
    };
    expect(await rejectionOf(launchHost(baseOptions(dd, { taskId: "live-task", claude })))).toMatchObject({ name: "HostLaunchRefusedError", reason: "host-alive", hostId: first.id });
    expect(asked).toBe(0);
    // another task is not affected
    const other = await launchHost(baseOptions(dd, { taskId: "other-task" }));
    pids.push(other.pid!);
    if (other.outcome === "launched") pids.push(other.agent.pid);
    expect(other.outcome).toBe("launched");
    // the lock was released by the refusal: the same refusal comes again, not "in progress"
    expect(await rejectionOf(launchHost(baseOptions(dd, { taskId: "live-task" })))).toMatchObject({ reason: "host-alive" });
  }, 60_000);

  test.skipIf(unixOnly)("what a dead host of the task left running is ended before the next host is spawned (§3.5; kill matrix rule 5)", async () => {
    const dd = makeDataDir("lleft-");
    dirs.push(dd);
    // The leftover: an agent that does not leave on SIGTERM, so it is gone only once the launch has waited for its end.
    const leftover = coreSpawn(["sh", "-c", 'trap "" TERM; sleep 30; :'], { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: childEnv() });
    pids.push(leftover.pid);
    let real: { pid: number; start: string; cmd: string } | null = null;
    const deadline = Date.now() + 5000;
    while (real === null && Date.now() < deadline) {
      const list = await systemProcessTable().list();
      if (list !== "lookup-failed") real = list.find((p) => p.pid === leftover.pid) ?? null;
      if (real === null) await new Promise((r) => setTimeout(r, 20));
    }
    expect(real).not.toBeNull();
    // Its host: gone (a pid that runs nothing), with the agent recorded.
    const oldId = newId();
    const state: HostState = {
      v: 1, id: oldId, key: "k".repeat(64), mode: "server", endpoint: `unix:${path.join(dd, "old.sock")}`,
      taskId: "late-task", runId: "old-run", host: { pid: 2_146_999_000, start: T0, cmd: "gone" },
      agent: { pid: real!.pid, start: real!.start, cmd: real!.cmd }, startedAt: Date.now(), driver: { v: 1 },
    } as HostState;
    mkdirSync(path.dirname(hostPaths(dd, oldId).state), { recursive: true, mode: 0o700 });
    writeFileSync(hostPaths(dd, oldId).state, JSON.stringify(state), { mode: 0o600 });
    writeRecords(dd, oldId, [{ k: "launched", agent: state.agent }]);
    let aliveAtSpawn: boolean | null = null;
    const s = spy(dd, (c) => writeRecords(dd, c.id, [{ k: "launched", agent: agentId }]));
    const fn = ((argv: string[], o: Record<string, unknown>) => {
      aliveAtSpawn = pidAlive(leftover.pid) && leftover.exitCode === null && leftover.signalCode === null;
      return (s.fn as unknown as (a: string[], b: Record<string, unknown>) => unknown)(argv, o);
    }) as unknown as NonNullable<LaunchHostOptions["spawn"]>;
    expect((await launchHost(baseOptions(dd, { spawn: fn, taskId: "late-task" }))).outcome).toBe("launched");
    expect(aliveAtSpawn as boolean | null).toBe(false);
  }, 30_000);

  for (const [what, make] of [
    ["a fresh log with no .json and no .launch", (dd: string, id: string) => writeFileSync(hostPaths(dd, id).log, "", { mode: 0o600 })],
    ["a state file that can't be read", (dd: string, id: string) => writeFileSync(hostPaths(dd, id).state, "{}", { mode: 0o644 })],
  ] as const) {
    test.skipIf(unixOnly)(`a host whose task can't be told blocks the launch while a process holds its id: ${what}`, async () => {
      const dd = makeDataDir("lamb-");
      dirs.push(dd);
      const s = spy(dd, (c) => writeRecords(dd, c.id, [{ k: "launched", agent: agentId }]));
      const id = newId();
      make(dd, id);
      // a process with the host's id in its command line: the host itself, as the process list sees it
      const holder = coreSpawn([process.execPath, "-e", "setInterval(() => {}, 1000)", "--id", id], { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: childEnv() });
      pids.push(holder.pid);
      const sawIt = async (): Promise<boolean> => {
        const list = await systemProcessTable().list();
        return list !== "lookup-failed" && list.some((p) => p.pid === holder.pid && p.cmd.includes(id));
      };
      const deadline = Date.now() + 5000;
      while (!(await sawIt()) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      expect(await sawIt()).toBe(true);
      expect(await rejectionOf(launchHost(baseOptions(dd, { spawn: s.fn, taskId: "amb-task", launchWaitMs: 300 })))).toMatchObject({ name: "HostLaunchRefusedError", reason: "host-unverified", hostId: id });
      expect(s.calls).toHaveLength(0);
      // positive control: with that process gone, nothing holds the id and the launch goes ahead
      process.kill(holder.pid, "SIGKILL");
      await holder.exited;
      expect((await launchHost(baseOptions(dd, { spawn: s.fn, taskId: "amb-task" }))).outcome).toBe("launched");
    });
  }

  test.skipIf(unixOnly)("Claude options given as a function are asked for after the wait for an agent that cannot be verified", async () => {
    const dd = makeDataDir("lunv-");
    dirs.push(dd);
    const leftover = coreSpawn(["sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: childEnv() });
    pids.push(leftover.pid);
    const system = systemProcessTable();
    const real = await system.read(leftover.pid);
    if (real === null || real === "lookup-failed") throw new Error("the leftover is not in the process list");
    // Its host is gone, and the recorded command line is another one: nothing is signalled, the launch waits for the pid to go.
    const oldId = newId();
    const agent = { pid: leftover.pid, start: real.start, cmd: "another-program --not-this-one" };
    const state: HostState = {
      v: 1, id: oldId, key: "k".repeat(64), mode: "claude-sdk", endpoint: `unix:${path.join(dd, "old.sock")}`,
      taskId: "unv-task", runId: "old-run", host: { pid: 2_146_999_000, start: T0, cmd: "gone" }, agent, startedAt: Date.now(), driver: { v: 1 },
    } as HostState;
    mkdirSync(path.dirname(hostPaths(dd, oldId).state), { recursive: true, mode: 0o700 });
    writeFileSync(hostPaths(dd, oldId).state, JSON.stringify(state), { mode: 0o600 });
    writeRecords(dd, oldId, [{ k: "launched", agent }]);
    let looked = 0;
    const table = { ...system, read: async (pid: number) => {
      if (pid === leftover.pid) looked += 1;
      return system.read(pid);
    } };
    const aliveWhenAsked: boolean[] = [];
    const s = spy(dd, (c) => writeRecords(dd, c.id, [{ k: "launched", agent: agentId }]));
    const launching = launchHost(baseOptions(dd, { spawn: s.fn, taskId: "unv-task", table, claude: async () => {
      aliveWhenAsked.push(leftover.exitCode === null && leftover.signalCode === null);
      return CLAUDE;
    } }));
    await waitUntil(() => looked >= 3, 10_000, "the launch to wait for it");
    expect([aliveWhenAsked, s.calls.length]).toEqual([[], 0]);
    leftover.kill("SIGKILL");
    expect((await launching).outcome).toBe("launched");
    expect(aliveWhenAsked).toEqual([false]);
    expect((JSON.parse(s.calls[0]!.launchText!) as HostLaunch).claude).toEqual(CLAUDE);
  }, 30_000);

  test("while they are being worked out only this task is locked; a function that throws leaves nothing behind and releases it", async () => {
    const dd = makeDataDir("lask-");
    dirs.push(dd);
    const s = spy(dd, (c) => writeRecords(dd, c.id, [{ k: "launched", agent: agentId }]));
    const answer = Promise.withResolvers<typeof CLAUDE>();
    let asked = 0;
    const claude = (): Promise<typeof CLAUDE> => {
      asked += 1;
      return answer.promise;
    };
    const slow = launchHost(baseOptions(dd, { spawn: s.fn, taskId: "slow", claude }));
    await waitUntil(() => asked === 1, 5_000, "the question");
    expect((await launchHost(baseOptions(dd, { spawn: s.fn, taskId: "other", claude: async () => CLAUDE }))).outcome).toBe("launched");
    expect(await rejectionOf(launchHost(baseOptions(dd, { spawn: s.fn, taskId: "slow", claude })))).toMatchObject({ reason: "launch-in-progress" });
    expect([asked, s.calls.length]).toEqual([1, 1]); // a refused launch does not ask
    const files = readdirSync(path.join(dd, "hosts"));

    answer.reject(new Error("stopped"));
    expect(await rejectionMessage(slow)).toBe("stopped");
    expect(s.calls).toHaveLength(1);
    expect(readdirSync(path.join(dd, "hosts"))).toEqual(files);
    expect((await launchHost(baseOptions(dd, { spawn: s.fn, taskId: "slow", claude: CLAUDE }))).outcome).toBe("launched");
    expect((JSON.parse(s.calls[1]!.launchText!) as HostLaunch).claude).toEqual(CLAUDE);
  });

  test.skipIf(unixOnly)("a sibling task's host that is between its .launch and its .json does not refuse a launch: the launch waits for the state file (F-C)", async () => {
    const dd = makeDataDir("lsib-");
    dirs.push(dd);
    const s = spy(dd, (c) => writeRecords(dd, c.id, [{ k: "launched", agent: agentId }]));
    // The sibling: a fresh log, no .json and no .launch, and a process that carries its id.
    const sibling = newId();
    writeFileSync(hostPaths(dd, sibling).log, "", { mode: 0o600 });
    const holder = coreSpawn([process.execPath, "-e", "setInterval(() => {}, 1000)", "--id", sibling], { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: childEnv() });
    pids.push(holder.pid);
    const sawIt = async (): Promise<boolean> => {
      const list = await systemProcessTable().list();
      return list !== "lookup-failed" && list.some((p) => p.pid === holder.pid && p.cmd.includes(sibling));
    };
    const until = Date.now() + 5000;
    while (!(await sawIt()) && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    expect(await sawIt()).toBe(true);
    // 300 ms later the sibling's host writes its state file, which names ANOTHER task.
    setTimeout(() => {
      const st: HostState = {
        v: 1,
        id: sibling,
        key: "k".repeat(64),
        mode: "claude-sdk",
        endpoint: `unix:${path.join(dd, "sib.sock")}`,
        taskId: "sibling-task",
        runId: "sibling-run",
        host: { pid: holder.pid, start: T0, cmd: "sibling" },
        agent: null,
        driver: { v: 1 },
      };
      writeFileSync(hostPaths(dd, sibling).state, JSON.stringify(st), { mode: 0o600 });
    }, 300);
    const t0 = Date.now();
    const res = await launchHost(baseOptions(dd, { spawn: s.fn, taskId: "mine", launchWaitMs: 8000 }));
    expect(res.outcome).toBe("launched");
    expect(s.calls).toHaveLength(1);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250); // it did wait for the state file
  }, 30_000);

  test.skipIf(unixOnly)("a dead host's agent is ended (§3.5) before the new host is spawned, and the lock is held until then", async () => {
    const dd = makeDataDir("lleft-");
    dirs.push(dd);
    const first = await launchHost(baseOptions(dd, { taskId: "crash-task" }));
    expect(first.outcome).toBe("launched");
    if (first.outcome !== "launched") throw new Error("not launched");
    pids.push(first.pid!, first.agent.pid);
    const state = readState(dd, first.id);
    expect(state.host.pid).toBe(first.pid!);
    expect(pidAlive(first.agent.pid)).toBe(true);
    // wait until the agent has printed its first line: killed while it is still starting, its first write
    // meets a closed pipe and it dies with the host, which is not the situation under test
    await waitUntil(() => readRecords(dd, first.id).some((r) => r.k === "out" && /ready/.test(String((r as { line?: string }).line))), 10_000, "the agent's first line");
    process.kill(first.pid!, "SIGKILL"); // the host crashes (our own child, by its pid)
    await waitUntil(() => !pidAlive(first.pid!), 10_000, "the host to die");
    expect(pidAlive(first.agent.pid)).toBe(true); // the agent was left behind

    let agentAliveAtSpawn: boolean | null = null;
    const s = spy(dd, (c) => {
      agentAliveAtSpawn = pidAlive(first.agent.pid);
      writeRecords(dd, c.id, [{ k: "launched", agent: agentId }]);
    });
    const second = launchHost(baseOptions(dd, { taskId: "crash-task", spawn: s.fn }));
    // a third launch while the second is still ending the leftovers is refused at once
    const third = launchHost(baseOptions(dd, { taskId: "crash-task", spawn: s.fn }));
    expect(await rejectionOf(third)).toMatchObject({ reason: "launch-in-progress" });
    expect((await second).outcome).toBe("launched");
    expect(agentAliveAtSpawn === false).toBe(true); // §3.5 had finished when the new host was spawned
    await waitUntil(() => !pidAlive(first.agent.pid), 10_000, "the old agent to be gone");
  }, 60_000);
});

describe("a real host started by launchHost", () => {
  test.skipIf(unixOnly)("starts the agent, consumes the launch file, keeps the key out of ps, and a client replays the log", async () => {
    const dd = makeDataDir("lr-");
    dirs.push(dd);
    const r = await launchHost(
      baseOptions(dd, { taskId: "real-1", mode: "server", argv: ["/bin/bash", "-c", "echo up; sleep 1; echo down; exit 5"] }),
    );
    pids.push(r.pid!);
    expect(r.outcome).toBe("launched");
    if (r.outcome !== "launched") throw new Error("not launched");
    pids.push(r.agent.pid);
    const p = hostPaths(dd, r.id);
    await waitUntil(() => existsSync(p.state), 10_000, "the state file");
    expect(existsSync(p.launch)).toBe(false); // read and deleted by the host
    expect(statSync(p.state).mode & 0o777).toBe(0o600);
    const state = readState(dd, r.id);
    expect(state.host.pid).toBe(r.pid!);
    expect(state.host.cmd).not.toContain(state.key);
    const procs = await systemProcessTable().list();
    expect(procs).not.toBe("lookup-failed");
    expect((procs as Array<{ cmd: string }>).some((x) => x.cmd.includes(state.key))).toBe(false);
    expect((procs as Array<{ cmd: string }>).some((x) => x.cmd.includes(r.id))).toBe(true); // positive control: the host is in that listing, by its id

    const client = new HostClient({ dataDir: dd, id: r.id });
    const seen: HostRecord[] = [];
    client.on("record", (x) => seen.push(x));
    await client.connect(0);
    await waitUntil(() => seen.some((x) => x.k === "exit"), 15_000, "the exit record");
    client.close();
    expect(seen.filter((x) => x.k === "out").map((x) => (x as { line: string }).line)).toEqual(["up", "down"]);
    expect(seen.find((x) => x.k === "exit")).toMatchObject({ code: 5, signal: null });
    expect(seen.map((x) => x.seq)).toEqual(seen.map((_, i) => i + 1));
  }, 60_000);

  test.skipIf(unixOnly)("an agent that can't start is reported as failed, from the host's own `fail` record", async () => {
    const dd = makeDataDir("lf-");
    dirs.push(dd);
    const r = await launchHost(baseOptions(dd, { taskId: "real-2", mode: "oneshot", argv: ["/definitely/not/here"] }));
    pids.push(r.pid!);
    expect(r.outcome).toBe("failed");
    expect(existsSync(hostPaths(dd, r.id).launch)).toBe(false);
    // a failed start does not block the next launch for the task
    const again = await launchHost(baseOptions(dd, { taskId: "real-2", mode: "oneshot", argv: ["/definitely/not/here"] }));
    pids.push(again.pid!);
    expect(again.outcome).toBe("failed");
  }, 60_000);
});

describe("kill -9 of the launching process (T21 acceptance)", () => {
  test.skipIf(unixOnly)("the host and agent keep running; a new client replays from record 1 and sees the same records and the exit", async () => {
    const dd = makeDataDir("lk-");
    dirs.push(dd);
    // A throwaway launcher: a bun process that launches the host, follows its records and prints them. The test
    // records its pid and ends it by that pid.
    const script = path.join(dd, "throwaway-launcher.ts");
    writeFileSync(
      script,
      `import { launchHost } from ${JSON.stringify(path.join(import.meta.dir, "launcher.ts"))};
import { HostClient } from ${JSON.stringify(path.join(import.meta.dir, "client.ts"))};
const dd = ${JSON.stringify(dd)};
const r = await launchHost({
  dataDir: dd, mode: "server", taskId: "kill-task", runId: "run-k",
  argv: ["/bin/bash", "-c", "echo up; sleep 3; echo down; exit 5"], cwd: dd,
  env: { PATH: process.env.PATH, HOME: process.env.HOME }, driver: { v: 1 }, idleMs: null,
  hostEnv: ${JSON.stringify({ ...FAST_ENV, AGETOR_HOST_TMP_BASE: dd })},
});
console.log("launched:" + JSON.stringify({ id: r.id, pid: r.pid, outcome: r.outcome, agent: r.agent }));
const c = new HostClient({ dataDir: dd, id: r.id });
c.on("record", (rec) => console.log("rec:" + JSON.stringify(rec)));
await c.connect(0);
setInterval(() => {}, 1000);
`,
    );
    const launcher = coreSpawn([process.execPath, script], { stdin: "ignore", stdout: "pipe", stderr: "inherit", env: childEnv({ NODE_ENV: "test" }) });
    pids.push(launcher.pid);
    const reader = (launcher.stdout as ReadableStream<Uint8Array>).getReader();
    let text = "";
    const pump = (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        text += new TextDecoder().decode(value);
      }
    })();
    const info = await waitUntil(() => /launched:(\{.*\})/.exec(text)?.[1], 30_000, "the launcher to report the host");
    const launched = JSON.parse(info) as { id: string; pid: number; outcome: string; agent: { pid: number } };
    pids.push(launched.pid, launched.agent.pid);
    expect(launched.outcome).toBe("launched");
    await waitUntil(() => /"line":"up"/.test(text), 20_000, "the launcher's client to see the first output");
    const beforeKill = text
      .split("\n")
      .filter((l) => l.startsWith("rec:"))
      .map((l) => JSON.parse(l.slice(4)) as HostRecord);
    expect(beforeKill.length).toBeGreaterThanOrEqual(3);

    process.kill(launcher.pid, "SIGKILL"); // the launching process dies, by the pid we recorded
    await launcher.exited;
    await pump.catch(() => {});
    expect(pidAlive(launcher.pid)).toBe(false);
    expect(pidAlive(launched.pid)).toBe(true); // the host lives
    expect(pidAlive(launched.agent.pid)).toBe(true); // and so does its agent

    // a new core: a new client, from record 1
    const client = new HostClient({ dataDir: dd, id: launched.id });
    const replay: HostRecord[] = [];
    client.on("record", (x) => replay.push(x));
    await client.connect(0);
    await waitUntil(() => replay.some((x) => x.k === "exit"), 20_000, "the exit record");
    client.close();
    expect(replay.map((x) => x.seq)).toEqual(replay.map((_, i) => i + 1)); // from record 1, whole
    expect(replay.slice(0, beforeKill.length)).toEqual(beforeKill); // the same records the first client saw
    expect(replay.filter((x) => x.k === "out").map((x) => (x as { line: string }).line)).toEqual(["up", "down"]);
    expect(replay.find((x) => x.k === "exit")).toMatchObject({ code: 5, signal: null });
    await waitUntil(() => !pidAlive(launched.pid), 15_000, "the host to exit");
  }, 120_000);
});

describe("pruneStaleHostRuntimes: old Windows runtime copies are removed at boot, never the copy this core launches from", () => {
  const win = { platform: "win32" as const, buildId: "b2" };
  function runtimeCopies(names: string[]): { dd: string; exe: string; root: string } {
    const dd = makeDataDir();
    dirs.push(dd);
    const bin = path.join(dd, "app-bin");
    mkdirSync(bin, { recursive: true });
    const exe = path.join(bin, "bun.exe");
    writeFileSync(exe, Buffer.alloc(500, 7));
    const root = path.join(dd, "host-runtime");
    for (const name of names) {
      mkdirSync(path.join(root, name), { recursive: true });
      writeFileSync(path.join(root, name, "agetor-host.exe"), "x");
    }
    return { dd, exe, root };
  }
  const options = (exe: string) => ({ hostCommandOptions: { execPath: exe, mainPath: path.join(path.dirname(exe), "index.js"), moduleDir: path.dirname(exe), exists: () => true } });

  test("the copy of this runtime and build stays; an older build's copy and another runtime's copy of an older build go", async () => {
    const { dd, exe, root } = runtimeCopies(["b1-aaaaaaaa", "b0-bbbbbbbb"]);
    const { runtimeDiscriminator } = await import("./runtime-copy.ts");
    const current = `b2-${runtimeDiscriminator(statSync(exe))}`;
    mkdirSync(path.join(root, current), { recursive: true });
    writeFileSync(path.join(root, current, "agetor-host.exe"), "x");
    const result = await pruneStaleHostRuntimes({ dataDir: dd, ...win, ...options(exe) });
    expect(result?.removed.map((f) => path.basename(f)).sort()).toEqual(["b0-bbbbbbbb", "b1-aaaaaaaa"]);
    expect(readdirSync(root)).toEqual([current]);
  });

  test("nothing is removed when the current copy cannot be named (no host program found, or an override that is not copied) or off Windows", async () => {
    const a = runtimeCopies(["b1-aaaaaaaa"]);
    expect(await pruneStaleHostRuntimes({ dataDir: a.dd, ...win, hostCommandOptions: { execPath: a.exe, mainPath: "/x/index.js", moduleDir: "/x", exists: () => false } })).toBeNull();
    expect(await pruneStaleHostRuntimes({ dataDir: a.dd, ...win, hostCommand: [a.exe, "host.js"] })).toBeNull();
    expect(await pruneStaleHostRuntimes({ dataDir: a.dd, buildId: "b2", platform: "linux", ...options(a.exe) })).toBeNull();
    expect(readdirSync(a.root)).toEqual(["b1-aaaaaaaa"]);
  });

  test("the core's boot reconciliation calls it after the hosts are reconciled, without awaiting it", () => {
    const source = readFileSync(path.join(import.meta.dir, "..", "orchestrator.ts"), "utf8");
    const call = source.indexOf("pruneStaleHostRuntimes(");
    expect(call).toBeGreaterThan(0);
    expect(source.slice(call - 5, call)).toBe("void ");
    expect(call).toBeGreaterThan(source.indexOf("export async function reconcileOrphans"));
    expect(call).toBeGreaterThan(source.indexOf("void sweepOrphanedHandoffCopiesAtBoot();") - 1);
  });
});
