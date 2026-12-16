// The Claude driver on a real agent host (`claude-sdk-driver-test-util.ts`), a usage limit found by a boot replay on a task
// whose account is in a stack of two (docs/plans/agent-host-claude-sdk.md §3.3, last paragraph: "A usage limit found during
// boot is settled first; the account switch runs after markBootReady()"; §5 "Usage limit while closed: one account switch
// after boot, not during it"). The lone-account case, where the run just fails, is the first test of
// claude-sdk-driver-boot.test.ts.
//
// The first account is the built-in `claude-code` on the suite's CLAUDE_CONFIG_DIR; this file adds a second Claude account with
// its own config folder under the suite's temp root and puts both in one stack. Both run the Claude stub, which logs the config
// folder every agent it starts was given. A core restart is the suite's `restartCore` (the driver's clients dropped, boot run
// again in this process), with `release: false` so the test stands where `markBootReady()` has not been called yet.

const WINDOWS_SKIP = process.platform === "win32";

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setupClaudeSdkSuite } from "./claude-sdk-driver-test-util.ts";

const {
  ROOT, STUB_LOG, CONFIG, DATA, readStubLog, stubIn, pidAlive, readRecords, tasks, runs, orchestrator, driver, registry, newTask,
  until, waitColumn, eventsOf, stubLaunches, hostIdOf, hostPidOf, start, restartCore, watchRunStatus,
} = await setupClaudeSdkSuite(() => import("./db.ts"));
const { harnesses } = await import("./db.ts");
const { snapshotHarnessState } = await import("./test-harness-state.ts");
const { harnessStacks } = await import("./harness-stacks.ts");
const { harnessSwapEvents } = await import("./harness-swap-history.ts");

const restoreHarnesses = snapshotHarnessState();
// A stack skips a member the file check reads as logged out (`loginEvidence` reads `.credentials.json`; the stub has no
// `auth status`, which fails open): both accounts get the file, each in its own config folder.
const ACCT2 = "csd-boot-stack-acct-2";
const ACCT2_HOME = path.join(ROOT, "claude-config-acct2");
mkdirSync(ACCT2_HOME, { recursive: true });
writeFileSync(path.join(ACCT2_HOME, ".claude.json"), "{}");
writeFileSync(path.join(ACCT2_HOME, ".credentials.json"), "{}");
writeFileSync(path.join(CONFIG, ".credentials.json"), "{}");
if (!harnesses.get(ACCT2)) harnesses.insert({ id: ACCT2, kind: "claude-code", label: "Claude (account 2)", home: ACCT2_HOME } as never);
harnesses.setEnabled(ACCT2, true);
const stack = await harnessStacks.create({ label: "boot limit stack", kind: "claude-code", members: ["claude-code", ACCT2] });

afterAll(async () => {
  await harnessStacks.delete(stack.id).catch(() => undefined);
  restoreHarnesses();
});

const historyOf = async (taskId: string) => (await harnessSwapEvents.page(stack.id, { limit: 50 })).events.filter((e) => e.taskId === taskId);
/** `--resume <id>` or `--resume=<id>`, as the SDK writes it. */
function resumedId(argv: string[]): string | null {
  const i = argv.indexOf("--resume");
  if (i >= 0) return argv[i + 1] ?? null;
  return argv.find((a) => a.startsWith("--resume="))?.slice("--resume=".length) ?? null;
}
/** The agents the stub started after the first `n`, with the config folder each was given. */
function launchesSince(n: number): Array<{ pid: number; argv: string[]; configDir: string | null }> {
  return readStubLog(STUB_LOG).flatMap((e) => (e.dir === "argv" && e.argv.includes("--input-format") ? [{ pid: e.pid, argv: e.argv, configDir: e.configDir }] : [])).slice(n);
}

describe.skipIf(WINDOWS_SKIP)("boot: a limit found by the replay, on a stack of two accounts", () => {
  test("the run is held and nothing switches before markBootReady(); then exactly one switch, and the successor runs on account 2 resuming the conversation", async () => {
    // The limited message is read by the agent only once the core is gone: it waits, read but not queued, while this file exists.
    const HOLD = path.join(ROOT, "read-hold");
    process.env.CLAUDE_STUB_READ_HOLD_FILE = HOLD;
    try {
      // A first turn with a tool call: the conversation exists on account 1, so the limit moves it (the transfer branch of the
      // continuation gate) instead of resending the limited prompt on a fresh session.
      const id = await newTask("lim-boot-stack", "say hello");
      const firstRun = await start(id);
      await waitColumn(id, "review");
      expect((await tasks.get(id))?.agent).toBe("claude-code");
      const sessionId = (await runs.get(firstRun))?.claudeSessionId ?? null;
      expect(sessionId).not.toBeNull();
      const hostId = await hostIdOf(firstRun);
      const hostPid = await hostPidOf(hostId);
      const agentPid = launchesSince(0).at(-1)!.pid;
      expect(launchesSince(0).at(-1)!.configDir).toBe(CONFIG);

      writeFileSync(HOLD, "");
      const sent = await orchestrator.sendInput(firstRun, "limit now __stub_limit__");
      expect(sent.delivered).toBe(true);
      await until(async () => stubIn(readStubLog(STUB_LOG)).some((m) => JSON.stringify(m).includes("limit now __stub_limit__")), 15_000, "the agent to receive the limited message");
      const limitedRun = (await runs.listForTask(id)).find((r) => r.id !== firstRun)!.id;
      driver.__disposeSdkDriverForTest(); // the core is away while the host works the limited turn out
      rmSync(HOLD, { force: true });
      await until(async () => readRecords(DATA, hostId).filter((r) => r.k === "turn").length === 2, 15_000, "the host to log the limited turn");
      const launches = stubLaunches().length;

      await restartCore({ release: false });
      // The replay found the limit (positive signal: its status line); the routes would be open now, and the switch has not run.
      await until(async () => (await eventsOf(id, "status")).some((e) => e.includes("switching once agetor is ready")), 15_000, "the held limit settlement");
      expect((await runs.get(limitedRun))?.status).toBe("running");
      expect((await runs.listForTask(id)).length).toBe(2);
      const held = await tasks.get(id);
      expect(held?.agent).toBe("claude-code");
      expect(held?.harnessState?.pendingSwap ?? null).toBeNull();
      expect(await historyOf(id)).toEqual([]);
      expect(launchesSince(launches)).toEqual([]); // no agent at all, so none on account 2
      // The switch's first step would stop the limited account's host: it still answers, and still nothing has moved.
      expect((await registry.hostLiveness(DATA, hostId)).kind).toBe("alive");
      expect((await runs.get(limitedRun))?.status).toBe("running");
      expect(await historyOf(id)).toEqual([]);
      expect((await tasks.get(id))?.agent).toBe("claude-code");

      const watch = watchRunStatus(id);
      try {
        orchestrator.releaseBootLimitSettlements(); // right after markBootReady()
        await until(async () => (await runs.listForTask(id)).length === 3, 30_000, "the successor run");
        await waitColumn(id, "review", 60_000);
      } finally {
        watch.stop();
      }
      // The limited run settled as the stack path says: failed, as a swap (its failure is not announced as a plain failure).
      expect((await runs.get(limitedRun))?.status).toBe("failed");
      expect(watch.seen.filter((s) => s.runId === limitedRun)).toEqual([{ status: "failed", reason: "harness-swap", runId: limitedRun }]);
      // Exactly one switch, a limit one, from account 1 to account 2, with the conversation moved.
      expect(await historyOf(id)).toEqual([expect.objectContaining({ trigger: "limit", fromHarnessId: "claude-code", toHarnessId: ACCT2, fromRunId: limitedRun, continuation: "transferred" })]);
      const successor = (await runs.listForTask(id)).find((r) => r.id !== firstRun && r.id !== limitedRun)!;
      expect(successor).toMatchObject({ agent: ACCT2, origin: "harness-swap", status: "succeeded", claudeSessionId: sessionId });
      expect((await tasks.get(id))?.agent).toBe(ACCT2);
      // One agent started, on account 2's config folder, resuming the conversation copied there; the old host and its agent are gone.
      const started = launchesSince(launches);
      expect(started.map((l) => ({ configDir: l.configDir, resume: resumedId(l.argv) }))).toEqual([{ configDir: ACCT2_HOME, resume: sessionId }]);
      expect(((await runs.get(successor.id)) as { hostId?: string | null } | null)?.hostId).not.toBe(hostId);
      await until(async () => !pidAlive(hostPid) && !pidAlive(agentPid), 30_000, "the limited account's host and agent to be gone");
      expect(existsSync(path.join(ACCT2_HOME, "projects")) && (readdirSync(path.join(ACCT2_HOME, "projects"), { recursive: true }) as string[]).some((f) => path.basename(f) === `${sessionId}.jsonl`)).toBe(true);
      await orchestrator.deleteTask(id);
    } finally {
      delete process.env.CLAUDE_STUB_READ_HOLD_FILE;
      rmSync(HOLD, { force: true });
    }
  }, 120_000);
});
