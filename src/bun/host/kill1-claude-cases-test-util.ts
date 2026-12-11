// T80a (docs/plans/agent-host-claude-sdk.md section 3.3, 3.4, section 5 ledger K1, K2, K4, K5, K10, K11): Claude, driven through the SDK
// by the repo's `claude` stub on a real detached host, while a REAL core process is killed with SIGKILL.
//
// kill.it.test.ts (T31) pins each of K1 to K5 for one task and one core. This file adds what the ledger asks beyond that: every case ends by
// comparing the task with the SAME prompts run UNINTERRUPTED (a core that is never killed): the same runs, rows in the same order with the same
// ids (run, session and uuid made neutral), the same messages and card; exactly one `exit:` settle row, one agent launch, one delivery and one
// notification. K2 runs once with an ordinary core and once with the background (login-item) core as the one that boots, K10 once with the core
// alive and once with it closed, K11 as a quit with the tasks kept and a reopen.
//
//   K1  mid-turn kill: host and agent keep running, the new core reattaches the same run, one settle, one notification
//   K2  the turn finishes while no core runs: the new core settles it with the real result, once (app core and background core)
//   K4  kill as the host comes up (no session id yet): one run, one delivery, one agent
//   K5  kill between a message's send and its acknowledgement: each message reaches the agent once
//   K10 the host is killed (core alive / core closed): the agent is ended, one terminal run, the next message resumes the conversation
//   K11 quit with "keep", reopen: the turn survives the quit and finishes under the new core
//
// Windows is skipped: the host tests, the stub (a `#!/usr/bin/env bun` script the SDK executes) and the signals are POSIX; the Windows
// rows are T86's (packaged, `windows-latest`).
//
// The cases are defined here once and registered by the entry files (kill-claude.it.test.ts, kill-claude-host-death.it.test.ts), two files so
// each stays well inside the 180 s of a file.

const WINDOWS_SKIP = process.platform === "win32";

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createKill1Harness, type Kill1Harness } from "./kill1-test-util.ts";

export type ClaudeKillCase = "K1" | "K2-app" | "K2-background" | "K4" | "K5" | "K10-alive" | "K10-closed" | "K11";

export async function defineClaudeKillCases(o: { prefix: string; port: number; cases: readonly ClaudeKillCase[] }): Promise<void> {
const H: Kill1Harness = await createKill1Harness({ prefix: o.prefix, port: o.port });

afterEach(() => H.afterCase());
afterAll(() => H.afterFile());

const only = (c: ClaudeKillCase): typeof test => (o.cases.includes(c) ? test : (test.skip as typeof test));

const TASK = { agent: "claude-code", model: "haiku-4.5", effort: "low", mode: "bypass" } as const;
const SLEEP = "__stub_sleep_6000__"; // a turn that is still running when the new core is up

async function newTask(title: string, prompt: string): Promise<string> {
  return H.createTask({ title, prompt, ...TASK });
}

async function deleteTask(id: string): Promise<void> {
  expect([200, 204]).toContain((await H.api("DELETE", `/tasks/${id}`)).status);
}

/** The outcomes of uninterrupted runs, by scenario name (each taken once per file, on the core of the case that needs it). */
const baselines = new Map<string, unknown>();
async function baselineOf(name: string, prompt: string, followUp?: string): Promise<{ first: unknown; second?: unknown }> {
  const cached = baselines.get(name);
  if (cached) return cached as { first: unknown; second?: unknown };
  const id = await newTask(`base ${name}`, prompt);
  await H.startTask(id);
  await H.untilReview(id);
  const first = await H.outcomeOf(id);
  expect((first as { runs: Array<{ status: string }> }).runs.map((r) => r.status)).toEqual(["succeeded"]);
  let second: unknown;
  if (followUp !== undefined) {
    await sendFollowUp(id, 0, followUp);
    await H.untilReview(id);
    second = await H.outcomeOf(id, 1);
    expect((second as { runs: Array<{ status: string }> }).runs.map((r) => r.status)).toEqual(["succeeded"]);
  }
  await deleteTask(id);
  const out = { first, second };
  baselines.set(name, out);
  return out;
}

/** The next message of a task, sent to the run `runIndex`: a Claude conversation resumes through the same session on a new run. */
async function sendFollowUp(taskId: string, runIndex: number, line: string): Promise<void> {
  const runs = H.runsOf(taskId);
  const sent = await H.api<{ delivered?: boolean }>("POST", `/runs/${runs[runIndex]!.id}/input`, { line });
  expect(sent.status).toBe(200);
  await H.until(() => H.messagesOf(taskId).some((m) => m.raw === line && m.state === "delivered"), 40_000, `the follow-up "${line}" to be delivered`);
}

/** The checks every interrupted case ends with. */
async function expectSettledOnce(id: string, base: unknown, host: { id: string }, launchesBefore: number, startedRowMissing = false): Promise<void> {
  // `startedRowMissing`: the informational `started — isolation: ...` row is written by the core that started the run, after the launch; a
  // core killed the moment the host came up never wrote it (and the replay writes everything else).
  const dropStarted = (o: unknown): unknown => ({ ...(o as object), events: (o as { events: string[][] }).events.filter((e) => !(e[0] === "status" && e[1]!.startsWith("started \u2014 isolation"))) });
  const got = startedRowMissing ? dropStarted(await H.outcomeOf(id)) : await H.outcomeOf(id);
  // On a mismatch the raw line uuids are the evidence (an `@<session>` tag on a re-read line is a second row, not the same one).
  expect(got, `raw rows: ${JSON.stringify(H.eventsOfTask(id).map((e) => [e.stream, e.data.slice(0, 40), e.lineUuid]))}`).toEqual(startedRowMissing ? dropStarted(base) : base);
  expect(H.runsOf(id)).toHaveLength(1); // one run for the one start
  expect(H.exitRows(id)).toHaveLength(1); // one settle
  expect(H.hostRecords(host.id).filter((r) => r.k === "turn")).toHaveLength(1);
  expect(H.claudeAgentLaunches()).toBe(launchesBefore + 1); // one agent for the one start
  for (const m of H.messagesOf(id)) {
    expect(m.state).toBe("delivered");
    expect(H.claudeTimesReceived(m.id)).toBe(1); // each message reached the agent once
  }
  expect((await H.settledPosts(id)).map((p) => p.kind)).toEqual(["succeeded"]); // one notification
}

describe.skipIf(WINDOWS_SKIP)("a core killed with SIGKILL: Claude on a real host (K1 K2 K4 K5 K10 K11)", () => {
  only("K1")(
    "K1: kill mid-turn: host and agent keep running, the new core reattaches the same run, one settle, one notification, same rows as an uninterrupted run",
    async () => {
      const first = await H.startCore();
      const base = await baselineOf("sleep", `work on it ${SLEEP}`);
      const launches = H.claudeAgentLaunches();
      const id = await newTask("k1", `work on it ${SLEEP}`);
      await H.startTask(id);
      await H.until(() => H.eventsOfTask(id).some((e) => e.data.includes("stub sleep")), 40_000, "the turn's tool call");
      const host = await H.untilHostWithAgent(id);
      const runId = H.runsOf(id)[0]!.id;

      await H.killCore(first);
      H.expectRunningWithoutCore(host);
      expect(H.hostRecords(host.id).filter((r) => r.k === "turn")).toHaveLength(0); // the turn is still going
      expect(H.notifierPosts(id)).toEqual([]); // the first core never saw the end

      await H.startCore();
      expect(H.runsOf(id).map((r) => [r.id, r.status])).toEqual([[runId, "running"]]); // the same run, reattached and not orphaned
      expect(await H.columnOf(id)).toBe("running");
      H.expectRunningWithoutCore(host);

      await H.untilReview(id);
      await expectSettledOnce(id, base.first, host, launches);
      await deleteTask(id);
    },
    170_000,
  );

  for (const [key, label, extraEnv, prompt] of [
    ["K2-app", "the app's core boots", {}, "short work __stub_sleep_1200__"],
    ["K2-background", "the background (login-item) core boots", { AGETOR_LAUNCHED_BY: "login-item" }, "short work __stub_sleep_1300__"],
  ] as const) {
    only(key)(
      `K2: the turn finishes while no core runs (${label}): settled with the real result, once, one notification`,
      async () => {
        const first = await H.startCore();
        const base = await baselineOf(prompt, prompt);
        const launches = H.claudeAgentLaunches();
        const id = await newTask("k2", prompt);
        await H.startTask(id);
        await H.until(() => H.eventsOfTask(id).some((e) => e.data.includes("stub sleep")), 40_000, "the turn's tool call");
        const host = await H.untilHostWithAgent(id);
        await H.killCore(first);
        await H.until(() => H.hostRecords(host.id).filter((r) => r.k === "turn").length === 1, 40_000, "the host to log the turn while no core runs");
        expect(H.runsOf(id)[0]!.status).toBe("running"); // nobody has settled it
        expect(H.notifierPosts(id)).toEqual([]);

        await H.startCore(extraEnv);
        await H.untilReview(id);
        expect(H.runsOf(id)[0]!.status).toBe("succeeded"); // the real result, not an orphan
        await expectSettledOnce(id, base.first, host, launches);
        await deleteTask(id);
      },
      170_000,
    );
  }

  only("K4")(
    "K4: kill as the host comes up, before the agent has a session id: one launch, one run, one delivery, same rows as an uninterrupted run",
    async () => {
      const first = await H.startCore();
      const base = await baselineOf("plain", "start of the world");
      const launches = H.claudeAgentLaunches();
      const id = await newTask("k4", "start of the world");
      // The kill lands the moment the host's state file appears: the host is up and the agent is being started, with no session id saved yet.
      const seen = new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          try {
            if (H.readdirSync(H.hostsDirPath).some((n) => n.endsWith(".json"))) {
              clearInterval(timer);
              resolve();
            }
          } catch {
            /* no hosts folder yet */
          }
        }, 2);
      });
      const starting = H.startTask(id).catch(() => undefined); // the core dies under this request
      await seen;
      await H.killCore(first);
      await starting;

      await H.startCore();
      await H.untilReview(id, 90_000);
      const host = H.hostOfRun(H.runsOf(id)[0]!.id);
      expect(host).not.toBeNull();
      await expectSettledOnce(id, base.first, host!, launches, true);
      await deleteTask(id);
    },
    170_000,
  );

  only("K5")(
    "K5: kill between a message's send and its acknowledgement: each message reaches the agent once, same rows as an uninterrupted run",
    async () => {
      // The agent keeps a message "read, not yet queued" for 2.5 s: the window between the host's send and the proof of delivery.
      const env = { CLAUDE_STUB_READ_DELAY_MS: "2500" };
      const first = await H.startCore(env);
      const prompt = "long work __stub_sleep_5000__";
      const baseId = await newTask("base k5", prompt);
      await H.startTask(baseId);
      await H.until(() => H.eventsOfTask(baseId).some((e) => e.data.includes("stub sleep")), 40_000, "the baseline's tool call");
      await H.api("POST", `/runs/${H.runsOf(baseId)[0]!.id}/input`, { line: "and also this one" });
      await H.untilReview(baseId, 60_000);
      const base = await H.outcomeOf(baseId);
      await deleteTask(baseId);

      const launches = H.claudeAgentLaunches();
      const id = await newTask("k5", prompt);
      await H.startTask(id);
      await H.until(() => H.eventsOfTask(id).some((e) => e.data.includes("stub sleep")), 40_000, "the turn's tool call");
      const host = await H.untilHostWithAgent(id);
      const runId = H.runsOf(id)[0]!.id;
      const sent = await H.api<{ delivered?: boolean }>("POST", `/runs/${runId}/input`, { line: "and also this one" });
      expect(sent.status).toBe(200);
      await H.waitUntil(() => H.hostRecords(host.id).some((r) => r.k === "cmd" && "msg" in r && r.msg !== undefined && r.msg !== ""), 30_000, "the host to log the sent message");
      const second = H.messagesOf(id).find((m) => m.raw === "and also this one");
      expect(second).toBeDefined();

      await H.killCore(first);
      H.expectRunningWithoutCore(host);
      await H.startCore(env);
      await H.untilReview(id, 90_000);
      expect(H.messagesOf(id)).toHaveLength(2);
      expect(H.messagesOf(id).find((m) => m.id === second!.id)!.attempts).toBe(1); // sent once; boot did not send it again
      await expectSettledOnce(id, base, host, launches);
      await deleteTask(id);
    },
    170_000,
  );

  for (const [key, label, coreAlive] of [
    ["K10-alive", "the core is alive", true],
    ["K10-closed", "the core is closed", false],
  ] as const) {
    only(key)(
      `K10: the host is killed mid-turn (${label}): the agent is ended, one terminal run, no duplicate, and the next message resumes the conversation`,
      async () => {
        const first = await H.startCore();
        // The conversation's own first turn, then a second turn, uninterrupted: what the resumed turn must look like.
        const base = await baselineOf("resume", "first part", "second part");
        const launches = H.claudeAgentLaunches();
        const id = await newTask("k10", "first part __stub_hang__"); // a turn that does not end by itself
        await H.startTask(id);
        await H.until(() => H.eventsOfTask(id).some((e) => e.stream === "tool_use"), 40_000, "the turn's tool call");
        const host = await H.untilHostWithAgent(id);
        const runId = H.runsOf(id)[0]!.id;
        await H.until(() => H.sessionIdOf("claude", runId) !== null, 30_000, "the conversation id on the run row");
        const session = H.sessionIdOf("claude", runId)!;

        if (!coreAlive) await H.killCore(first);
        await H.killHost(host.id); // SIGKILL: no record, no `turn`, no `exit`; the agent is left behind
        if (!coreAlive) await H.startCore();

        await H.until(() => H.runsOf(id)[0]!.status !== "running", 90_000, "the run to leave running");
        const run = H.runsOf(id)[0]!;
        expect(run.status).not.toBe("succeeded"); // never a success for a turn that did not finish
        expect(["failed", "orphaned"]).toContain(run.status);
        expect(["blocked", "ready"]).toContain(await H.columnOf(id));
        await H.until(() => !H.pidAlive(host.agentPid), 40_000, "the agent left behind to be ended (plan section 3.5)");
        // The dying agent writes "[Request interrupted by user]" to the transcript when its pipe to the dead host closes, whenever it gets to
        // it (before or after the run settled): that line ends a turn, it never opens one, so no "Claude continued on its own" run opens
        // on the dead host's id (claude-sdk-driver `cannotStartTurn`). The line is awaited as a positive signal, not slept on.
        await H.until(() => H.transcriptHas(id, "[Request interrupted by user]"), 40_000, "the dying agent's interrupt line in the transcript");
        expect(H.runsOf(id), "a run opened for the dead host's last transcript line").toHaveLength(1); // no second run for the one start
        expect(H.runsOf(id).map((r) => r.status)).not.toContain("running"); // nothing left running on the dead host
        expect(H.claudeAgentLaunches()).toBe(launches + 1); // nothing started the turn again
        // One notification entry (every post carries the task's own id, so the OS entry is replaced): never "succeeded".
        const kinds = (await H.settledPosts(id)).map((p) => p.kind);
        expect(kinds.length).toBeGreaterThan(0);
        expect(kinds).not.toContain("succeeded");

        // The next message resumes the same conversation on a new host.
        await sendFollowUp(id, 0, "second part");
        await H.untilReview(id, 90_000);
        const runs = H.runsOf(id);
        expect(runs).toHaveLength(2);
        expect(runs[1]!.status).toBe("succeeded");
        expect(H.sessionIdOf("claude", runs[1]!.id)).toBe(session);
        // The resumed turn goes through a NEW host with `--resume`, which the uninterrupted second turn (served by the idle host of the
        // first) does not: so the rows are not the same list, but the turn's own rows are: the message, the reply, one settle, one turn record.
        const rows = H.eventsOfRun(runs[1]!.id);
        expect(rows.some((e) => e.stream === "status" && e.data.startsWith("resuming claude session"))).toBe(true);
        expect(rows.filter((e) => e.stream === "assistant" && e.data === "stub reply: second part"), `the resumed run's rows: ${JSON.stringify(rows.map((e) => [e.stream, e.data.slice(0, 60)]))}; runs: ${JSON.stringify(runs)}`).toHaveLength(1);
        const wantedAssistant = (base.second as { events: Array<Array<string | null>> }).events.filter((e) => e[0] === "assistant").map((e) => String(e[1]));
        expect(rows.filter((e) => e.stream === "assistant").map((e) => e.data)).toEqual(wantedAssistant);
        expect(rows.filter((e) => e.stream === "status" && e.data.startsWith("exit:"))).toHaveLength(1);
        // The first message was read by the agent before the host died: it is delivered, or (an orphaned run) handed back to the tray; it is
        // never `sending`, `queued` or sent again. The second is delivered once.
        const msgs = H.messagesOf(id);
        expect(msgs.filter((m) => m.raw === "second part").map((m) => m.state)).toEqual(["delivered"]);
        expect(msgs.filter((m) => m.raw.startsWith("first part")).every((m) => m.state === "delivered")).toBe(true);
        expect(H.claudeTimesReceived(msgs.find((m) => m.raw === "second part")!.id)).toBe(1);
        await deleteTask(id);
      },
      170_000,
    );
  }

  only("K11")(
    "K11: quit with the tasks kept, reopen: the host and agent survive the quit, the new core reattaches, the turn finishes, same rows as an uninterrupted run",
    async () => {
      const first = await H.startCore();
      const base = await baselineOf("sleep", `work on it ${SLEEP}`);
      const launches = H.claudeAgentLaunches();
      const id = await newTask("k11", `work on it ${SLEEP}`);
      await H.startTask(id);
      await H.until(() => H.eventsOfTask(id).some((e) => e.data.includes("stub sleep")), 40_000, "the turn's tool call");
      const host = await H.untilHostWithAgent(id);
      const runId = H.runsOf(id)[0]!.id;

      await H.quitCore(first); // POST /daemon/shutdown: the same path as `agetor daemon stop`, tasks kept
      expect(first.proc.exitCode).not.toBeNull();
      H.expectRunningWithoutCore(host);
      expect(H.runsOf(id).map((r) => [r.id, r.status])).toEqual([[runId, "running"]]); // the quit cancelled and orphaned nothing
      expect(H.notifierPosts(id)).toEqual([]);

      await H.startCore();
      expect(H.runsOf(id).map((r) => [r.id, r.status])).toEqual([[runId, "running"]]);
      expect(await H.columnOf(id)).toBe("running");
      await H.untilReview(id);
      await expectSettledOnce(id, base.first, host, launches);
      await deleteTask(id);
    },
    170_000,
  );
});
}
