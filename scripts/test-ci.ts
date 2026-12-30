#!/usr/bin/env bun
/**
 * Parallel, shard-aware test runner for `src/` (`bun test`).
 *
 * `bun test` executes test files sequentially in a single process, so the 700+
 * test files under `src/` take ~21 minutes on a single runner — and a single
 * hung file blocks the entire process until the CI job timeout fires.
 *
 * This runner:
 *   1. Discovers every `*.test.{ts,tsx}` file under `src/`.
 *   2. Partitions files deterministically across `--shard i/N` using Longest
 *      Processing Time (LPT) weights so every CI shard has balanced runtime.
 *   3. Runs a pool of `--workers W` concurrent `bun test` child processes:
 *      - Slow files (>= 8s) run in their own isolated process.
 *      - Fast files are packed into small batches (~16 files / <= 12s weight)
 *        to keep Bun startup overhead minimal while still isolating failures.
 *      - Event-loop-lag / responsiveness tests run solo after the parallel pool
 *        drains in their shard, avoiding CPU-contention flakes.
 *   4. Leaves isolation to `src/test-preload.ts`, which gives every process its own `TMPDIR`, so
 *      concurrent workers never collide.
 *   5. Enforces a hard per-unit watchdog (`--unit-timeout-ms`, default 180s) so
 *      a hung test is killed cleanly and named immediately instead of burning
 *      a 60-minute CI timeout.
 */

import { cpus } from "node:os";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "..");

/** Durations in seconds of the slow files, so LPT sharding balances shards evenly. The older entries were measured on CI
 *  (`macos-15`); the agent-host ones on a developer machine. Unlisted files default to `DEFAULT_FILE_WEIGHT_S`. */
export const FILE_WEIGHT_SECONDS: Readonly<Record<string, number>> = {
  "src/bun/orchestrator-opencode-server.test.ts": 52,
  "src/bun/pipeline-runner.test.ts": 50,
  "src/bun/orchestrator-fx.test.ts": 49,
  "src/bun/remote/session.test.ts": 38,
  // The OpenCode server suite with real agent hosts, in three parts (about 216 s whole, more than one unit may take).
  "src/bun/opencode-server.test.ts": 70,
  "src/bun/opencode-server-adopt.test.ts": 70,
  "src/bun/opencode-server-restart.test.ts": 70,
  "src/bun/opencode-server-direct.test.ts": 29,
  "src/shared/claude-ext.test.ts": 29,
  "src/bun/remote/it/revoke.it.test.ts": 29,
  "src/cli/tui/Dashboard.test.tsx": 29,
  "src/bun/server-remote-access.test.ts": 25,
  "src/bun/remote/it/data.it.test.ts": 24,
  "src/bun/remote/it/previews.it.test.ts": 23,
  "src/bun/opencode-driver.test.ts": 22,
  "src/bun/orchestrator-spawn-budget.test.ts": 21,
  "src/bun/remote/it/link-gating.it.test.ts": 20,
  "src/bun/subagent-watcher-tick.test.ts": 17,
  "src/cli/logs.test.ts": 17,
  "src/bun/orchestrator-claude-session-fresh.test.ts": 16,
  "src/bun/worktree.test.ts": 16,
  "src/bun/remote/it/terminal.it.test.ts": 14,
  "src/bun/clone.test.ts": 14,
  "src/bun/clone-endpoint.test.ts": 14,
  "src/bun/claude-tailer-death.test.ts": 14,
  "src/bun/pipeline-stop-spawn-claim.test.ts": 13,
  "src/bun/orchestrator-harness-fix-round.test.ts": 13,
  "src/bun/remote/gateway.test.ts": 12,
  "src/bun/agents.test.ts": 12,
  "src/bun/task-dir-fs.test.ts": 12,
  "src/bun/server-keepalive.test.ts": 11,
  "src/bun/orchestrator-copilot.test.ts": 11,
  "src/bun/orchestrator-send-budget.test.ts": 10,
  "src/bun/orchestrator-harness-fixes.test.ts": 10,
  "src/bun/claude-subagents-yield.test.ts": 9,
  "src/cli/tui/AnswerOverlay.test.tsx": 9,
  "src/cli/manage.test.ts": 9,
  "src/bun/orchestrator-multi-repo.test.ts": 8,
  "src/bun/event-loop-lag.test.ts": 8,
  "src/bun/fx-acp.test.ts": 8,
  "src/bun/caller-fs.test.ts": 7,
  "src/bun/orchestrator-multi-repo-remove.test.ts": 7,
  "src/bun/db-rpc-worker.test.ts": 7,
  "src/bun/agent-status.test.ts": 7,
  "src/bun/worktree-multi-repo-safety.test.ts": 7,
  "src/bun/remote/relay-link.test.ts": 6,
  "src/bun/fx-resume-endpoint.test.ts": 6,
  "src/bun/headless-handoff-launch-settle.test.ts": 6,
  "src/bun/orchestrator-harness-switch-now.test.ts": 6,
  "src/bun/harness-mirror.test.ts": 6,
  "src/bun/subagent-watcher-drift.test.ts": 6,
  "src/bun/headless-lag-retention-boot.test.ts": 6,
  "src/bun/login-daemon.test.ts": 6,
  "src/bun/orchestrator-cursor.test.ts": 5,
  "src/bun/fixtures/opencode/fake-serve.test.ts": 5,
  "src/bun/remote/it/frames.it.test.ts": 5,
  "src/bun/retention.test.ts": 4,
  "src/bun/host/host-process.test.ts": 44,
  "src/bun/host/claude-sdk-mode.stub.test.ts": 20,
  "src/bun/host/registry.test.ts": 13,
  "src/bun/host/host.test.ts": 13,
  "src/bun/host/launcher.test.ts": 11,
  "src/bun/host/host-runtimes.test.ts": 8,
  "src/bun/host/client.test.ts": 2,
  "src/bun/host/claude-ext-session.test.ts": 6,
  // The extensions manager. Real helper sessions and hosts on the Claude stub first, then the files that only run `claude` subcommands
  // of the stub, git or the disclaimed tools.
  // The integration files were timed several times: the slowest run counts.
  "src/bun/claude-ext/it-launch.test.ts": 65,
  "src/bun/claude-ext/it-live-session.test.ts": 50,
  "src/bun/claude-ext/it-account.test.ts": 49,
  "src/bun/claude-ext/it-propagate.test.ts": 38,
  "src/cli/commands/claude-ext.it.test.ts": 28,
  "src/bun/claude-ext/it-secrets.test.ts": 20,
  "src/bun/orchestrator-claude-ext.test.ts": 38,
  "src/bun/claude-ext/routes.test.ts": 16,
  "src/bun/claude-ext/index.test.ts": 12,
  "src/bun/claude-sdk-driver-ext.test.ts": 8,
  "src/bun/claude-ext/session.test.ts": 6,
  "src/bun/claude-ext/skills.test.ts": 15,
  "src/bun/claude-ext/config-read.test.ts": 10,
  "src/bun/claude-ext/claude-cli.test.ts": 17,
  "src/bun/claude-ext/server-edit-orphans.test.ts": 17,
  "src/bun/claude-ext/git-unknown.test.ts": 14,
  "src/bun/claude-trust.git.test.ts": 8,
  "src/bun/claude-ext/servers.test.ts": 5,
  "src/bun/claude-ext/server-edit-journal.test.ts": 3,
  "src/bun/claude-ext/approvals.test.ts": 3,
  "src/bun/claude-ext/rules.test.ts": 8,
  "src/bun/claude-ext/plugins.test.ts": 6,
  "src/bun/claude-ext/settings-edit.test.ts": 5,
  "src/bun/claude-ext/hooks.test.ts": 4,
  "src/bun/fixtures/claude/claude-stub-ext.test.ts": 14,
  // Changed with it, and slow enough to fill a batch on their own.
  "src/bun/fixtures/claude/claude-stub.test.ts": 25,
  "src/bun/claude-sdk-driver-session.test.ts": 11,
  "src/bun/host/claude-sdk-mode.test.ts": 5,
  // T31: a real second core killed with SIGKILL (five cases, each boots two cores), and real leaked hosts.
  "src/bun/host/kill.it.test.ts": 60,
  // T80a: real cores killed with SIGKILL, one-shot kinds (four tasks per case) and Claude (one task per case).
  "src/bun/host/kill-oneshot.it.test.ts": 85,
  // The same harness: a one-shot host frozen while the core is killed (§7.2 "Core crash" x F), and a follow-up turn killed mid-turn.
  "src/bun/host/kill-oneshot-more.it.test.ts": 60,
  "src/bun/host/kill-crew-queue.it.test.ts": 25,
  "src/bun/host/kill-claude.it.test.ts": 60,
  "src/bun/host/kill-claude-host-death.it.test.ts": 70,
  // T82: real hosts on the API port the driver test file also pins (4467), so it never shares a moment with another file using it.
  "src/bun/claude-sdk-driver-rules.test.ts": 25,
  // T80b: real cores killed with SIGKILL while Cursor, fx and Antigravity run on a host (ten cases and a baseline each: the tenth
  // freezes the host while the core is killed, and waits out more than 15 s of the new core's retries), and OpenCode 2.x on its server host.
  "src/bun/host/kill-acp.it.test.ts": 60,
  "src/bun/host/kill-acp-fx.it.test.ts": 60,
  "src/bun/host/kill-acp-antigravity.it.test.ts": 60,
  "src/bun/host/kill-opencode-server.it.test.ts": 50,
  "src/bun/host/kill-opencode-server-cards.it.test.ts": 30,
  "src/bun/host/kill-opencode-server-start.it.test.ts": 45,
  "src/bun/host/kill-opencode-server-host-gone.it.test.ts": 140,
  "src/test-host-sweep.test.ts": 13,
  // S40: real hosts started by an in-process orchestrator or driver, measured alone on a dev machine (macOS CI runners are slower:
  // `--unit-timeout-ms` of ci.yml is 240 s).
  // The Claude driver suite on real hosts, in four files (S61: it was one file of about 195 s, close to the unit limit).
  "src/bun/claude-sdk-driver.test.ts": 45,
  "src/bun/claude-sdk-driver-hosts.test.ts": 51,
  "src/bun/claude-sdk-driver-holds.test.ts": 50,
  "src/bun/claude-sdk-driver-boot.test.ts": 51,
  // A limit found by the boot replay on a stack of two Claude accounts (one switch, after markBootReady()).
  "src/bun/claude-sdk-driver-boot-stack.test.ts": 8,
  // §7.2 row Account switch on real hosts (cells B, D, E, F), measured 9 to 15 s alone.
  "src/bun/host/lifecycle-account.it.test.ts": 15,
  // The ACP host suite, one file per kind (S61, the same reason). The first is Cursor's.
  "src/bun/orchestrator-acp-host.test.ts": 25,
  "src/bun/orchestrator-acp-host-fx.test.ts": 19,
  "src/bun/orchestrator-acp-host-antigravity.test.ts": 19,
  "src/bun/orchestrator-oneshot-host.test.ts": 42,
  "src/bun/orchestrator-stop-all.test.ts": 8,
  "src/bun/orchestrator-held-stop.test.ts": 3,
  "src/bun/subagent-stop-route.test.ts": 9,
  "src/bun/fx-acp-host.test.ts": 34,
  "src/bun/antigravity-acp-host.test.ts": 22,
  "src/bun/codex-exec.test.ts": 10,
  "src/bun/acp-host-transport.test.ts": 28,
  "src/bun/copilot-exec.test.ts": 11,
  "src/bun/gemini-exec.test.ts": 10,
  "src/bun/opencode-run.test.ts": 7,
  "src/bun/orchestrator-antigravity-acp.test.ts": 12,
  "src/bun/cursor-acp.test.ts": 3,
  "src/bun/antigravity-acp.test.ts": 11,
  "src/bun/server-antigravity.test.ts": 4,
  "src/bun/antigravity-assembled.integration.test.ts": 3,
  "src/bun/agents-codex-env-file.test.ts": 2,
};

/** Timing/event-loop-gap tests that should run with no sibling workers active
 *  so OS scheduling jitter cannot cause false-positive latency failures. */
export const EXCLUSIVE_FILES: ReadonlySet<string> = new Set([
  "src/bun/subagent-watcher-tick.test.ts",
  // A real Chrome.
  "src/bun/browser/agent-tools.test.ts",
  "src/bun/browser/tabs.test.ts",
  "src/bun/browser/test-run.test.ts",
  "src/bun/remote/live/live-view.test.ts",
  "src/bun/remote/it/live.it.test.ts",
  // Stand-ins for an emulator and a simulator, each a process that draws.
  "src/bun/devices/agent-tools.test.ts",
  "src/bun/devices/android.test.ts",
  "src/bun/devices/ios.test.ts",
  "src/bun/orchestrator-send-budget.test.ts",
  "src/bun/event-loop-lag.test.ts",
  "src/bun/subagent-watcher-drift.test.ts",
  "src/bun/retention.test.ts",
  // Real agent hosts: each starts detached processes and signals them, and the
  // memory test measures a host's RSS, so none may share the machine with workers.
  "src/bun/host/host-process.test.ts",
  "src/bun/host/claude-sdk-mode.stub.test.ts",
  "src/bun/host/registry.test.ts",
  "src/bun/host/launcher.test.ts",
  "src/bun/host/client.test.ts",
  "src/bun/host/claude-ext-session.test.ts",
  // The extensions manager on the Claude stub: real helper sessions (`host/main.ts ext-session`) and real task hosts.
  "src/bun/claude-ext/session.test.ts",
  // Real commands ended through the process list, inside bounds of a second or two.
  "src/bun/claude-ext/claude-cli.test.ts",
  "src/bun/claude-ext/index.test.ts",
  "src/bun/claude-ext/routes.test.ts",
  "src/bun/orchestrator-claude-ext.test.ts",
  "src/bun/crew-lead.it.test.ts",
  "src/bun/crew-lead-acp.it.test.ts",
  "src/bun/claude-ext/it-live-session.test.ts",
  "src/bun/claude-ext/it-launch.test.ts",
  "src/bun/claude-ext/it-account.test.ts",
  "src/bun/claude-ext/it-propagate.test.ts",
  "src/bun/claude-ext/it-secrets.test.ts",
  "src/bun/claude-ext/server-edit-orphans.test.ts",
  "src/cli/commands/claude-ext.it.test.ts",
  "src/bun/host/host.test.ts",
  "src/bun/host/host-runtimes.test.ts",
  "src/bun/host/process-tree.test.ts",
  "src/bun/host/acp-mode.test.ts",
  "src/bun/host/security.test.ts",
  // Real cores started and SIGKILLed on a fixed port, with real hosts and agents behind them; the sweep test leaks
  // real hosts and ends them by scanning the process table, so no sibling worker may be starting hosts meanwhile.
  "src/bun/host/kill.it.test.ts",
  "src/bun/host/kill-oneshot.it.test.ts",
  "src/bun/host/kill-oneshot-more.it.test.ts",
  "src/bun/host/kill-crew-queue.it.test.ts",
  "src/bun/host/kill-claude.it.test.ts",
  "src/bun/host/kill-claude-host-death.it.test.ts",
  "src/bun/claude-sdk-driver-rules.test.ts",
  "src/bun/host/kill-acp.it.test.ts",
  "src/bun/host/kill-acp-fx.it.test.ts",
  "src/bun/host/kill-acp-antigravity.it.test.ts",
  "src/bun/host/kill-opencode-server.it.test.ts",
  "src/bun/host/kill-opencode-server-cards.it.test.ts",
  "src/bun/host/kill-opencode-server-start.it.test.ts",
  "src/bun/host/kill-opencode-server-host-gone.it.test.ts",
  // T81: real hosts and agents started by an in-process orchestrator, frozen (SIGSTOP), killed and ended through every mechanism.
  "src/bun/host/lifecycle.it.test.ts",
  "src/bun/host/lifecycle-more.it.test.ts",
  "src/bun/host/lifecycle-account.it.test.ts",
  "src/bun/orchestrator-k13-mid-turn.test.ts",
  "src/bun/claude-trust.it.test.ts",
  "src/test-host-sweep.test.ts",
  // S40: an in-process orchestrator or driver that starts real host processes (and, for the ACP and one-shot kinds, real stubs) of its own:
  // they pin HOME, CLAUDE_CONFIG_DIR, CODEX_HOME and the data folder, and none may share the machine with a worker that is starting hosts too.
  "src/bun/claude-sdk-driver.test.ts",
  "src/bun/message-authorship.test.ts",
  "src/bun/claude-sdk-driver-hosts.test.ts",
  "src/bun/claude-sdk-driver-holds.test.ts",
  "src/bun/claude-sdk-driver-ext.test.ts",
  "src/bun/claude-sdk-driver-boot.test.ts",
  "src/bun/claude-sdk-driver-boot-stack.test.ts",
  "src/bun/orchestrator-acp-host.test.ts",
  "src/bun/orchestrator-acp-host-fx.test.ts",
  "src/bun/orchestrator-acp-host-antigravity.test.ts",
  "src/bun/orchestrator-acp-host-rovo.test.ts",
  "src/bun/orchestrator-oneshot-host.test.ts",
  "src/bun/orchestrator-stop-all.test.ts",
  "src/bun/orchestrator-held-stop.test.ts",
  "src/bun/subagent-stop-route.test.ts",
  "src/bun/fx-acp-host.test.ts",
  "src/bun/antigravity-acp-host.test.ts",
  "src/bun/codex-exec.test.ts",
  "src/bun/acp-host-transport.test.ts",
  "src/bun/copilot-exec.test.ts",
  "src/bun/gemini-exec.test.ts",
  "src/bun/opencode-run.test.ts",
  "src/bun/opencode-server.test.ts",
  "src/bun/opencode-server-adopt.test.ts",
  "src/bun/opencode-server-restart.test.ts",
  "src/bun/orchestrator-claude-session-fresh.test.ts",
  "src/bun/cursor-acp.test.ts",
  "src/bun/orchestrator-antigravity-acp.test.ts",
  "src/bun/antigravity-acp.test.ts",
  "src/bun/server-antigravity.test.ts",
  "src/bun/antigravity-assembled.integration.test.ts",
  "src/bun/orchestrator-copilot.test.ts",
  "src/bun/agents-codex-env-file.test.ts",
  // Its two `opencode run` cases (kill switch, OpenCode 1.x) start one-shot hosts.
  "src/bun/orchestrator-opencode-server.test.ts",
]);

export const DEFAULT_FILE_WEIGHT_S = 0.4;

export interface CliOptions {
  shardIndex: number; // 1-based
  shardTotal: number;
  workers: number;
  unitTimeoutMs: number;
  batchSize: number;
  batchWeightS: number;
  soloThresholdS: number;
  dryRun: boolean;
}

export interface WorkUnit {
  label: string;
  files: string[];
  estimatedS: number;
  exclusive: boolean;
}

export function weightOf(relPath: string): number {
  return FILE_WEIGHT_SECONDS[relPath] ?? DEFAULT_FILE_WEIGHT_S;
}

function parsePositiveInt(flag: string, raw: string | undefined): number {
  if (!raw || !/^\d+$/.test(raw)) throw new Error(`${flag} expects a positive integer (got "${raw ?? ""}")`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`${flag} must be >= 1 (got "${raw}")`);
  return n;
}

export function parseCliArgs(argv: string[], cpuCount = cpus().length): CliOptions {
  let shardIndex = 1;
  let shardTotal = 1;
  let workers = Math.max(1, Math.min(cpuCount, 8));
  let unitTimeoutMs = 180_000;
  let batchSize = 16;
  let batchWeightS = 12;
  let soloThresholdS = 8;
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--dry-run") {
      dryRun = true;
    } else if (a === "--shard") {
      const raw = argv[++i] ?? "";
      const m = /^(\d+)\/(\d+)$/.exec(raw);
      if (!m) throw new Error(`--shard expects <i>/<N>, e.g. 1/4 (got "${raw}")`);
      shardIndex = Number(m[1]);
      shardTotal = Number(m[2]);
      if (shardTotal < 1 || shardIndex < 1 || shardIndex > shardTotal) {
        throw new Error(`--shard out of range: ${raw}`);
      }
    } else if (a === "--workers") {
      workers = parsePositiveInt("--workers", argv[++i]);
    } else if (a === "--unit-timeout-ms") {
      unitTimeoutMs = parsePositiveInt("--unit-timeout-ms", argv[++i]);
    } else if (a === "--batch-size") {
      batchSize = parsePositiveInt("--batch-size", argv[++i]);
    } else if (a === "--batch-weight-s") {
      batchWeightS = parsePositiveInt("--batch-weight-s", argv[++i]);
    } else if (a === "--solo-threshold-s") {
      soloThresholdS = parsePositiveInt("--solo-threshold-s", argv[++i]);
    } else {
      throw new Error(`unknown flag: ${a}`);
    }
  }

  return { shardIndex, shardTotal, workers, unitTimeoutMs, batchSize, batchWeightS, soloThresholdS, dryRun };
}

export function discoverTestFiles(repoRoot = REPO_ROOT): string[] {
  const glob = new Bun.Glob("**/*.{test,spec}.{ts,tsx,js,jsx}");
  const files: string[] = [];
  for (const rel of glob.scanSync(path.join(repoRoot, "src"))) {
    files.push(`src/${rel.replaceAll(path.sep, "/")}`);
  }
  files.sort();
  return files;
}

/** Deterministic weighted partition across `totalShards` shards.
 *  Spreads `EXCLUSIVE_FILES` first so no shard stacks multiple solo files, then
 *  assigns remaining files longest-first (LPT) to the lightest shard. */
export function partitionShards(files: string[], totalShards: number): string[][] {
  if (totalShards < 1) throw new Error(`totalShards must be >= 1 (got ${totalShards})`);
  const shards: Array<{ load: number; exCount: number; files: string[] }> = Array.from({ length: totalShards }, () => ({
    load: 0,
    exCount: 0,
    files: [],
  }));

  const exclusive = files.filter((f) => EXCLUSIVE_FILES.has(f)).sort((a, b) => weightOf(b) - weightOf(a) || a.localeCompare(b));
  const normal = files.filter((f) => !EXCLUSIVE_FILES.has(f)).sort((a, b) => weightOf(b) - weightOf(a) || a.localeCompare(b));

  for (const f of exclusive) {
    let best = 0;
    for (let i = 1; i < shards.length; i++) {
      const a = shards[i]!;
      const b = shards[best]!;
      if (a.exCount < b.exCount || (a.exCount === b.exCount && a.load < b.load)) best = i;
    }
    shards[best]!.files.push(f);
    shards[best]!.load += weightOf(f);
    shards[best]!.exCount++;
  }
  for (const f of normal) {
    let best = 0;
    for (let i = 1; i < shards.length; i++) {
      if (shards[i]!.load < shards[best]!.load) best = i;
    }
    shards[best]!.files.push(f);
    shards[best]!.load += weightOf(f);
  }

  return shards.map((s) => s.files);
}

/** Groups a shard's files into execution units:
 *  - `EXCLUSIVE_FILES`: solo units run after the parallel pool drains.
 *  - Slow files (>= `soloThresholdS`): individual isolated units (longest first).
 *  - Fast files: packed into small batches up to `batchSize` files and `batchWeightS` seconds. */
export function planUnits(
  files: string[],
  opts: { batchSize: number; batchWeightS: number; soloThresholdS: number },
): { parallel: WorkUnit[]; exclusive: WorkUnit[] } {
  const exclusive: WorkUnit[] = [];
  const slow: WorkUnit[] = [];
  const fast: string[] = [];

  for (const f of files) {
    const w = weightOf(f);
    if (EXCLUSIVE_FILES.has(f)) {
      exclusive.push({ label: f, files: [f], estimatedS: w, exclusive: true });
    } else if (w >= opts.soloThresholdS) {
      slow.push({ label: f, files: [f], estimatedS: w, exclusive: false });
    } else {
      fast.push(f);
    }
  }

  exclusive.sort((a, b) => b.estimatedS - a.estimatedS || a.label.localeCompare(b.label));
  slow.sort((a, b) => b.estimatedS - a.estimatedS || a.label.localeCompare(b.label));
  fast.sort((a, b) => weightOf(b) - weightOf(a) || a.localeCompare(b));

  const batches: WorkUnit[] = [];
  let curFiles: string[] = [];
  let curWeight = 0;
  const flush = () => {
    if (curFiles.length === 0) return;
    const label = curFiles.length === 1 ? curFiles[0]! : `batch(${curFiles.length} files, ${curFiles[0]} …)`;
    batches.push({ label, files: curFiles, estimatedS: curWeight, exclusive: false });
    curFiles = [];
    curWeight = 0;
  };

  for (const f of fast) {
    const w = weightOf(f);
    if (curFiles.length > 0 && (curFiles.length >= opts.batchSize || curWeight + w > opts.batchWeightS)) {
      flush();
    }
    curFiles.push(f);
    curWeight += w;
  }
  flush();

  const parallel = [...slow, ...batches].sort((a, b) => b.estimatedS - a.estimatedS || a.label.localeCompare(b.label));
  return { parallel, exclusive };
}

interface UnitResult {
  unit: WorkUnit;
  ok: boolean;
  timedOut: boolean;
  exitCode: number;
  durationMs: number;
  pass: number;
  fail: number;
  skip: number;
  output: string;
}

function parseBunCounts(output: string): { pass: number; fail: number; skip: number } {
  const pass = Number(/^\s*(\d+)\s+pass\b/m.exec(output)?.[1] ?? 0);
  const fail = Number(/^\s*(\d+)\s+fail\b/m.exec(output)?.[1] ?? 0);
  const skip = Number(/^\s*(\d+)\s+skip\b/m.exec(output)?.[1] ?? 0);
  return { pass, fail, skip };
}

/**
 * How long a unit may run before it is taken to be hung. An exclusive unit gets twice the limit: it runs alone, several are
 * whole real-core suites that take two minutes on a developer machine, and nothing here has been timed on a runner (S61).
 */
export function watchdogMs(unit: WorkUnit, unitTimeoutMs: number): number {
  return unit.exclusive ? unitTimeoutMs * 2 : unitTimeoutMs;
}

async function runUnit(unit: WorkUnit, unitTimeoutMs: number): Promise<UnitResult> {
  const timeoutMs = watchdogMs(unit, unitTimeoutMs);
  const start = performance.now();
  const absFiles = unit.files.map((f) => path.resolve(REPO_ROOT, f));
  const proc = Bun.spawn([process.execPath, "test", ...absFiles], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
    env: process.env,
  });

  let timedOut = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const watchdog = setTimeout(() => {
    timedOut = true;
    try { proc.kill("SIGTERM"); } catch { /* already dead */ }
    killTimer = setTimeout(() => {
      try { proc.kill("SIGKILL"); } catch { /* already dead */ }
    }, 2_000);
  }, timeoutMs);

  const collectStream = (stream: ReadableStream<Uint8Array>) => {
    const chunks: string[] = [];
    const decoder = new TextDecoder();
    const reader = stream.getReader();
    const done = (async () => {
      try {
        while (true) {
          const { done: eof, value } = await reader.read();
          if (eof) break;
          if (value) chunks.push(decoder.decode(value, { stream: true }));
        }
        const tail = decoder.decode();
        if (tail) chunks.push(tail);
      } catch {
        // Pipe closed or cancelled after child exit.
      } finally {
        try { reader.releaseLock(); } catch { /* ignore */ }
      }
    })();
    return {
      done,
      cancel: () => reader.cancel().catch(() => {}),
      text: () => chunks.join(""),
    };
  };

  const outReader = collectStream(proc.stdout);
  const errReader = collectStream(proc.stderr);

  const exitCode = await proc.exited;
  clearTimeout(watchdog);
  if (killTimer) clearTimeout(killTimer);

  // Give pipes up to 2 s to flush after exit, then cancel so a grandchild that
  // inherited stdout/stderr can never stall the runner waiting for EOF.
  await Promise.race([
    Promise.all([outReader.done, errReader.done]),
    new Promise<void>((r) => setTimeout(r, 2_000)),
  ]);
  await Promise.all([outReader.cancel(), errReader.cancel()]);

  const durationMs = performance.now() - start;
  const output = [outReader.text(), errReader.text()].filter(Boolean).join("\n");
  const counts = parseBunCounts(output);
  return {
    unit,
    ok: !timedOut && exitCode === 0,
    timedOut,
    exitCode,
    durationMs,
    ...counts,
    output,
  };
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  const allFiles = discoverTestFiles(REPO_ROOT);
  const shards = partitionShards(allFiles, opts.shardTotal);
  const shardFiles = shards[opts.shardIndex - 1]!;
  const { parallel, exclusive } = planUnits(shardFiles, opts);

  const estParallelSum = parallel.reduce((s, u) => s + u.estimatedS, 0);
  const estExclusiveSum = exclusive.reduce((s, u) => s + u.estimatedS, 0);
  console.log(
    `[test-ci] shard ${opts.shardIndex}/${opts.shardTotal}: ${shardFiles.length}/${allFiles.length} files ` +
      `(${parallel.length} parallel units across ${opts.workers} workers + ${exclusive.length} exclusive, ` +
      `est ~${Math.round(estParallelSum / opts.workers + estExclusiveSum)}s)`,
  );

  if (opts.dryRun) {
    console.log("Parallel units:");
    for (const u of parallel) console.log(`  ~${u.estimatedS.toFixed(1).padStart(5)}s  ${u.label}`);
    if (exclusive.length > 0) {
      console.log("Exclusive units:");
      for (const u of exclusive) console.log(`  ~${u.estimatedS.toFixed(1).padStart(5)}s  ${u.label}`);
    }
    return;
  }

  const t0 = performance.now();
  const totalUnits = parallel.length + exclusive.length;
  let completed = 0;
  const results: UnitResult[] = [];

  const record = (res: UnitResult) => {
    completed++;
    results.push(res);
    const secs = (res.durationMs / 1000).toFixed(1).padStart(5);
    const status = res.timedOut ? "TIMEOUT" : res.ok ? "PASS" : `FAIL(${res.exitCode})`;
    console.log(`[${String(completed).padStart(String(totalUnits).length)}/${totalUnits}] ${status.padEnd(7)} ${secs}s  ${res.unit.label}`);
    if (!res.ok) {
      console.error(`\n--- ${status}: ${res.unit.files.join(", ")} ---`);
      console.error(res.output.trimEnd());
      console.error(`--- end ${status} ---\n`);
    }
  };

  let nextIdx = 0;
  const workerCount = Math.min(opts.workers, Math.max(1, parallel.length));
  const workerLoop = async () => {
    while (nextIdx < parallel.length) {
      const unit = parallel[nextIdx++]!;
      const res = await runUnit(unit, opts.unitTimeoutMs);
      record(res);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => workerLoop()));

  for (const unit of exclusive) {
    const res = await runUnit(unit, opts.unitTimeoutMs);
    record(res);
  }

  const wallS = ((performance.now() - t0) / 1000).toFixed(1);
  const totalPass = results.reduce((s, r) => s + r.pass, 0);
  const totalFail = results.reduce((s, r) => s + r.fail, 0);
  const totalSkip = results.reduce((s, r) => s + r.skip, 0);
  const failedUnits = results.filter((r) => !r.ok);

  console.log(`\n[test-ci] shard ${opts.shardIndex}/${opts.shardTotal} finished in ${wallS}s: ${totalPass} pass, ${totalFail} fail, ${totalSkip} skip across ${shardFiles.length} files.`);
  const slowest = [...results].sort((a, b) => b.durationMs - a.durationMs).slice(0, 10);
  console.log("[test-ci] slowest units:");
  for (const r of slowest) {
    console.log(`  ${(r.durationMs / 1000).toFixed(1).padStart(5)}s  ${r.unit.label}`);
  }

  if (failedUnits.length > 0) {
    console.error(`\n[test-ci] ${failedUnits.length} unit(s) failed:`);
    for (const r of failedUnits) {
      console.error(`  - ${r.timedOut ? "TIMEOUT" : `exit ${r.exitCode}`}: ${r.unit.files.join(", ")}`);
    }
    process.exit(1);
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`[test-ci] ${(err as Error).message}`);
    process.exit(1);
  });
}
