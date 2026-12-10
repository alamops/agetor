// POSIX-only test suite (shell stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

/**
 * T60a, §3.3: the notification policy is installed FIRST in the headless core's boot, before the database is ready and
 * before any agent host's log is replayed, so a run that boot settles (a "done", a "needs input", a limit, or a run
 * orphaned by the restart) is announced like any other. Boots the real headless daemon as a subprocess against a data dir
 * that holds one run an earlier build left `running` in a terminal session that cannot be followed (no session id), with
 * a stub notifier helper, and reads what the helper was asked to post. A policy installed after the boot pass would miss
 * the run's settle and the helper would never be called with that task's notification.
 *
 * Seeding happens in a separate `bun` process (db.ts is a process-wide singleton). The data dirs are never this process's
 * own, so removing them with `rmSync` once the daemon has exited is safe.
 */
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const DB_MODULE = path.join(import.meta.dir, "db.ts");
const MASTER_TOKEN = randomBytes(32).toString("hex");

async function seed(dir: string): Promise<{ taskId: string; runId: string }> {
  const script = `
    const { tasks, runs } = await import(${JSON.stringify(DB_MODULE)});
    const taskId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const now = Date.now();
    tasks.insert({
      id: taskId, title: "left running by the update", prompt: "p", agent: "claude-code", workdir: "/tmp",
      isolation: "none", taskType: "task", branch: null, branchSource: "created", worktreePath: null,
      baseRef: null, prUrl: null, mode: null, model: null, effort: null, speed: "off", maxMode: false,
      references: [], backlog: [], plans: [], draft: null, column: "running", runId,
      createdAt: now, updatedAt: now, hasOpenableRun: false, pendingInteractionCount: 0,
      openTerminalCount: 0, archivedAt: null,
    });
    runs.insert({
      id: runId, taskId, agent: "claude-code", status: "running", startedAt: now, endedAt: null,
      exitCode: null, tmuxSession: "agetor-from-an-earlier-build", claudeSessionId: null, codexSessionId: null,
      cursorSessionId: null, geminiSessionId: null, fxSessionId: null,
    });
    console.log(JSON.stringify({ taskId, runId }));
  `;
  const proc = Bun.spawn(["bun", "-e", script], {
    cwd: process.cwd(),
    env: { ...process.env, AGETOR_DATA_DIR: dir },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`seed failed (${code}): ${err}`);
  const line = out.trim().split("\n").filter((l) => l.startsWith("{")).pop();
  if (!line) throw new Error(`seed printed nothing: ${out}`);
  return JSON.parse(line);
}

async function waitFor<T>(what: string, fn: () => T | null, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v !== null) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(100);
  }
}

test.skipIf(AGETOR_WINDOWS_SKIP)("a run the boot orphans is announced: the notification policy is in place before the boot pass", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "agetor-boot-notify-"));
  const dir = path.join(root, "data");
  mkdirSync(dir, { recursive: true });
  for (const sub of ["home", "claude", "codex"]) mkdirSync(path.join(root, sub), { recursive: true });
  const calls = path.join(root, "notifier-calls.log");
  const notifier = path.join(root, "notifier");
  writeFileSync(notifier, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(calls)}\nexit 0\n`);
  chmodSync(notifier, 0o755);
  // A tmux that records every call: boot never starts or asks tmux (C6, T54), so its log stays empty.
  const tmuxCalls = path.join(root, "tmux-calls.log");
  const tmuxBin = path.join(root, "tmux");
  writeFileSync(tmuxBin, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(tmuxCalls)}\ncase "$*" in *-V*) echo "tmux 3.4"; exit 0;; esac\nexit 1\n`);
  chmodSync(tmuxBin, 0o755);
  const seeded = await seed(dir);
  // An ephemeral port: found by binding port 0 and letting it go, so a fixed number cannot collide with another process.
  const probe = Bun.serve({ port: 0, fetch: () => new Response("") });
  const port = probe.port;
  await probe.stop(true);

  const proc = Bun.spawn(["bun", "src/bun/headless.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOME: path.join(root, "home"),
      CLAUDE_CONFIG_DIR: path.join(root, "claude"),
      CODEX_HOME: path.join(root, "codex"),
      AGETOR_DATA_DIR: dir,
      AGETOR_API_PORT: String(port),
      AGETOR_TMUX_BIN: tmuxBin,
      AGETOR_API_TOKEN: MASTER_TOKEN,
      AGETOR_DAEMON_IDLE_MS: "0",
      AGETOR_HEADLESS_NOTIFICATIONS: "1",
      AGETOR_NOTIFIER_BIN: notifier,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  let stderrText = "";
  void (async () => {
    const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      stderrText += decoder.decode(value, { stream: true });
    }
  })();
  void new Response(proc.stdout as ReadableStream<Uint8Array>).text();
  try {
    const base = `http://127.0.0.1:${port}`;
    let up = false;
    for (let i = 0; i < 150 && !up; i++) {
      try {
        up = (await fetch(`${base}/health`, { signal: AbortSignal.timeout(300) })).ok;
      } catch {
        /* not up yet */
      }
      if (!up) await Bun.sleep(100);
    }
    if (!up) throw new Error(`daemon never came up: ${stderrText}`);

    // The helper was asked to post the task's notification (its title is the webview's own for a run the restart orphaned).
    const posted = await waitFor(
      "the notification of the orphaned run",
      () => {
        if (!existsSync(calls)) return null;
        const line = readFileSync(calls, "utf8").split("\n").find((l) => l.includes("Task failed"));
        return line ?? null;
      },
      20_000,
    );
    expect(posted).toContain("left running by the update");
    expect(posted).toContain(seeded.taskId);

    const res = await fetch(`${base}/daemon/shutdown`, { method: "POST", headers: { authorization: `Bearer ${MASTER_TOKEN}` } });
    expect(res.status).toBe(200);
    expect(await proc.exited).toBe(0);
    // The whole boot and the stop never ran tmux: no start-server, no has-session, nothing.
    expect(existsSync(tmuxCalls) ? readFileSync(tmuxCalls, "utf8") : "").toBe("");
  } finally {
    proc.kill();
    await proc.exited;
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
