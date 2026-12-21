// POSIX-only test suite (a shebang script stands in for `claude`).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

// `agent-host usage` (host/claude-usage.ts): the real Agent SDK drives a small fake `claude` that answers the
// `initialize` and `get_usage` control requests. Proves what the plan asks of the usage call: no prompt, no saved
// session, hooks and MCP servers off, `skip_behaviors: true`, and that a missing or rejected call is an answer
// (`{ok:false}`), never an exception.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = mkdtempSync(path.join(tmpdir(), "claude-usage-host-"));
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR", "CLAUDE_AGENT_SDK_VERSION", "NoDefaultCurrentDirectoryInExePath"]);
process.env.HOME = path.join(root, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(root, "claude-config");
process.env.CODEX_HOME = path.join(root, "codex-home");
process.env.AGETOR_DATA_DIR = path.join(root, "data");

import { fetchClaudeUsage, runClaudeUsage, spawnThroughCore, type ClaudeUsageOutput } from "./claude-usage.ts";
import { snapshotTestEnv, rmTestRoot } from "../test-data-dir.ts";
import { endVerified, readProcIdRetry } from "./process-tree.ts";
import type { ProcId } from "./protocol.ts";

afterAll(() => {
  rmTestRoot(root, path.join(root, "data"));
  restoreEnv();
});

const FAKE_CLAUDE = path.join(import.meta.dir, "..", "usage", "fixtures", "fake-usage-claude.ts");
let counter = 0;

function fresh(): { cwd: string; log: string } {
  const dir = path.join(root, `run-${(counter += 1)}`);
  const cwd = path.join(dir, "cwd");
  mkdirSync(cwd, { recursive: true });
  return { cwd, log: path.join(dir, "fake.log") };
}

function env(mode: string, log: string): Record<string, string> {
  return { ...(process.env as Record<string, string>), FAKE_CLAUDE_USAGE_MODE: mode, FAKE_CLAUDE_USAGE_LOG: log };
}

function readLog(log: string): Array<Record<string, unknown>> {
  return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [];
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Ends a process the test's own script started, read from a file, through the verified path (CLAUDE.md: a test ends only a pid
 * it started, through the same check): only while its pid, start time and command line are still the ones read at the start.
 */
async function endStarted(id: ProcId | null | "lookup-failed"): Promise<void> {
  if (id === null || id === "lookup-failed" || !pidAlive(id.pid)) return;
  await endVerified(id, { alone: true, termWaitMs: 500, unverifiedWaitMs: 1_000 });
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("agent-host usage: the SDK's usage call on the installed claude", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("returns the plan windows with no prompt, no session, no hooks and no MCP servers", async () => {
    const { cwd, log } = fresh();
    const out = await fetchClaudeUsage({ bin: FAKE_CLAUDE, cwd, env: env("ok", log) });
    expect(out).toMatchObject({ ok: true, source: "sdk", planType: "max" });
    if (!out.ok) throw new Error("unreachable");
    // limits[] is preferred over the scalar fields: ids and labels come from the server's rows.
    expect(out.windows.map((w) => [w.id, w.label, w.usedPercent])).toEqual([
      ["session", "Session (5h)", 12],
      ["weekly_all", "Weekly", 51],
    ]);
    expect(out.windows[1]?.resetsAtMs).toBe(Date.parse("2026-12-12T12:00:00+00:00"));
    expect(Math.abs(out.fetchedAtMs - Date.now())).toBeLessThan(60_000);

    const entries = readLog(log);
    const argv = (entries.find((e) => e.dir === "argv")?.argv ?? []) as string[];
    // No saved session, the user's hooks off, MCP servers only from the (empty) flag set.
    expect(argv).toContain("--no-session-persistence");
    expect(argv).toContain("--strict-mcp-config");
    const settingsAt = argv.indexOf("--settings");
    expect(settingsAt).toBeGreaterThanOrEqual(0);
    expect(JSON.parse(argv[settingsAt + 1] ?? "{}")).toMatchObject({ disableAllHooks: true });
    // The lines the process received: control requests only, never a user message.
    const received = entries.filter((e) => e.dir === "in").map((e) => JSON.parse(e.line as string) as { type: string; request?: Record<string, unknown> });
    expect(received.length).toBeGreaterThan(0);
    expect(received.every((m) => m.type === "control_request")).toBe(true);
    const usageRequest = received.find((m) => m.request?.subtype === "get_usage");
    expect(usageRequest?.request).toMatchObject({ subtype: "get_usage", skip_behaviors: true });
    // It ran in the empty folder it was given, and wrote nothing there.
    expect(entries.find((e) => e.dir === "argv")?.cwd).toBe(realpathSync(cwd));
    expect(readdirSync(cwd)).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an account with no plan limits is an answer, not an error", async () => {
    const { cwd, log } = fresh();
    expect(await fetchClaudeUsage({ bin: FAKE_CLAUDE, cwd, env: env("no-plan", log) })).toEqual({ ok: false, source: "sdk", reason: "no-plan-limits" });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a claude that rejects the request reads as failed, and carries none of its text", async () => {
    const { cwd, log } = fresh();
    const out = await fetchClaudeUsage({ bin: FAKE_CLAUDE, cwd, env: env("error", log) });
    expect(out).toEqual({ ok: false, source: "sdk", reason: "failed" });
    expect(JSON.stringify(out)).not.toContain("Unsupported control request");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a missing binary reads as failed, quickly", async () => {
    const { cwd } = fresh();
    const started = Date.now();
    expect(await fetchClaudeUsage({ bin: path.join(root, "no-such-claude"), cwd })).toEqual({ ok: false, source: "sdk", reason: "failed" });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a claude that never answers ends at the budget, and its process is gone", async () => {
    const { cwd, log } = fresh();
    const out = await fetchClaudeUsage({ bin: FAKE_CLAUDE, cwd, env: env("silent", log), timeoutMs: 1_500 });
    expect(out).toEqual({ ok: false, source: "sdk", reason: "timeout" });
    const pid = readLog(log).find((e) => e.dir === "argv")?.pid as number;
    expect(typeof pid).toBe("number");
    const deadline = Date.now() + 5_000;
    while (pidAlive(pid) && Date.now() < deadline) await Bun.sleep(50);
    expect(pidAlive(pid)).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("stopping the claude it started ends what that claude started too", async () => {
    const dir = path.join(root, `tree-${(counter += 1)}`);
    mkdirSync(dir, { recursive: true });
    const script = path.join(dir, "parent.sh");
    const childFile = path.join(dir, "child");
    writeFileSync(script, `sleep 300 &\necho $! > "${childFile}.tmp"; mv "${childFile}.tmp" "${childFile}"\nexec sleep 300\n`);
    for (const how of ["abort", "kill", "end"] as const) {
      rmSync(childFile, { force: true });
      const abort = new AbortController();
      const proc = spawnThroughCore({ command: "/bin/sh", args: [script], cwd: dir, env: { PATH: "/usr/bin:/bin" }, signal: abort.signal });
      const exited = new Promise<void>((resolve) => proc.once("exit", () => resolve()));
      const deadline = Date.now() + 10_000;
      while (!existsSync(childFile) && Date.now() < deadline) await Bun.sleep(20);
      const child = Number(readFileSync(childFile, "utf8"));
      // Read while it runs, so the clean-up below ends this process and no other one that took its pid since.
      const childId = await readProcIdRetry(child);
      try {
        expect(pidAlive(child)).toBe(true);
        if (how === "abort") abort.abort();
        else if (how === "kill") proc.kill("SIGTERM");
        else await proc.end();
        await exited;
        const gone = Date.now() + 8_000;
        while (pidAlive(child) && Date.now() < gone) await Bun.sleep(50);
        expect(pidAlive(child), how).toBe(false);
      } finally {
        await endStarted(childId); // the script this test wrote started it
      }
    }
  }, 60_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("an SDK with no usage call reads as method-missing (the core then uses the cache), and the session is closed", async () => {
    let closed = 0;
    const out = await fetchClaudeUsage({
      bin: FAKE_CLAUDE,
      loadSdk: async () => ({
        query: (() => ({ close: () => (closed += 1) })) as never,
      }),
    });
    expect(out).toEqual({ ok: false, source: "sdk", reason: "method-missing" });
    expect(closed).toBe(1);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("without a folder it makes its own and removes it", async () => {
    const { log } = fresh();
    const out = await fetchClaudeUsage({ bin: FAKE_CLAUDE, env: env("ok", log) });
    expect(out.ok).toBe(true);
    const cwd = readLog(log).find((e) => e.dir === "argv")?.cwd as string;
    expect(path.basename(cwd)).toMatch(/^agetor-usage-/);
    expect(existsSync(cwd)).toBe(false);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("agent-host usage: the subcommand the host dispatches to", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("prints one JSON line and exits 0, for an answer and for an empty one alike", async () => {
    const { cwd, log } = fresh();
    const saved = { mode: process.env.FAKE_CLAUDE_USAGE_MODE, log: process.env.FAKE_CLAUDE_USAGE_LOG };
    process.env.FAKE_CLAUDE_USAGE_MODE = "ok";
    process.env.FAKE_CLAUDE_USAGE_LOG = log;
    try {
      const lines: string[] = [];
      expect(await runClaudeUsage(["--bin", FAKE_CLAUDE, "--cwd", cwd], (l) => lines.push(l))).toBe(0);
      expect(lines).toHaveLength(1);
      expect(lines[0]?.endsWith("\n")).toBe(true);
      const parsed = JSON.parse(lines[0] ?? "") as ClaudeUsageOutput;
      expect(parsed).toMatchObject({ ok: true, source: "sdk", planType: "max" });

      process.env.FAKE_CLAUDE_USAGE_MODE = "no-plan";
      const empty: string[] = [];
      expect(await runClaudeUsage(["--bin", FAKE_CLAUDE, "--cwd", cwd], (l) => empty.push(l))).toBe(0);
      expect(JSON.parse(empty[0] ?? "")).toEqual({ ok: false, source: "sdk", reason: "no-plan-limits" });
    } finally {
      for (const [key, value] of [["FAKE_CLAUDE_USAGE_MODE", saved.mode], ["FAKE_CLAUDE_USAGE_LOG", saved.log]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("arguments without --bin answer bad-arguments and start nothing", async () => {
    const lines: string[] = [];
    expect(await runClaudeUsage(["--cwd", root], (l) => lines.push(l))).toBe(0);
    expect(JSON.parse(lines[0] ?? "")).toEqual({ ok: false, source: "sdk", reason: "bad-arguments" });
    expect(await runClaudeUsage([], (l) => lines.push(l))).toBe(0);
    expect(JSON.parse(lines[1] ?? "")).toEqual({ ok: false, source: "sdk", reason: "bad-arguments" });
    // A flag with no value is not a value.
    expect(await runClaudeUsage(["--bin"], (l) => lines.push(l))).toBe(0);
    expect(JSON.parse(lines[2] ?? "")).toEqual({ ok: false, source: "sdk", reason: "bad-arguments" });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the source never reads a login (no keychain, no credentials file, no token field)", () => {
    const code = readFileSync(path.join(import.meta.dir, "claude-usage.ts"), "utf8").replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(/find-generic-password|\.credentials\.json|accessToken|claudeAiOauth|api\.anthropic\.com/);
  });
});

