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
//   K4  kill while the agent is being started (held, no session id yet): one run, one delivery, one agent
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
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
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
    "K4: kill while the agent is being started and has no session id: one launch, one run, one delivery, same rows as an uninterrupted run",
    async () => {
      // The window is held, not raced: with the gate file absent the stub reads its stdin and answers nothing, so no session id reaches the
      // host. The baseline runs with the gate open from the start.
      const gate = path.join(H.ROOT, "start-gate-k4");
      writeFileSync(gate, "open\n");
      const env = { CLAUDE_STUB_START_GATE_FILE: gate };
      const first = await H.startCore(env);
      const base = await baselineOf("plain", "start of the world");
      rmSync(gate, { force: true });
      const launches = H.claudeAgentLaunches();
      const id = await newTask("k4", "start of the world");
      await H.startTask(id);
      // The host is up and has spawned the agent (`launched` is in its log); the agent has told it no session id, and the run row has none.
      // The stub writes its own launch line a moment after the host has logged `launched`, so the wait covers both.
      await H.until(() => {
        const rid = H.runsOf(id)[0]?.id;
        const h = rid ? H.hostOfRun(rid) : null;
        return h !== null && h.agentPid !== null && H.hostRecords(h.id).some((r) => r.k === "launched") && H.claudeAgentLaunches() === launches + 1;
      }, 40_000, "the host with its agent launched");
      const runId = H.runsOf(id)[0]!.id;
      const host = H.hostOfRun(runId)!;
      expect(H.hostRecords(host.id).some((r) => r.k === "session")).toBe(false);
      expect(H.sessionIdOf("claude", runId)).toBeNull();
      expect(H.claudeAgentLaunches()).toBe(launches + 1);

      await H.killCore(first);
      H.expectRunningWithoutCore({ hostPid: host.hostPid, agentPid: host.agentPid! });
      await H.startCore(env);
      await Bun.sleep(1_500);
      expect(H.runsOf(id).map((r) => [r.id, r.status])).toEqual([[runId, "running"]]); // found, not failed or orphaned
      expect(H.hostRecords(host.id).some((r) => r.k === "session")).toBe(false); // still inside the window
      expect(H.claudeAgentLaunches()).toBe(launches + 1);
      writeFileSync(gate, "open\n");

      await H.untilReview(id, 90_000);
      await expectSettledOnce(id, base.first, host, launches);
      await deleteTask(id);
    },
    170_000,
  );

  only("K5")(
    "K5: kill between a message's send and its acknowledgement (it is `sending` at the kill): each message reaches the agent once, same rows as an uninterrupted run",
    async () => {
      // The window is held, not timed: while the hold file exists the agent keeps a message "read, not yet queued". The baseline has no hold.
      const hold = path.join(H.ROOT, "read-hold-k5");
      const env = { CLAUDE_STUB_READ_HOLD_FILE: hold };
      const first = await H.startCore(env);
      const prompt = "long work __stub_sleep_12000__"; // long enough that the turn is still running when the held message is read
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
      writeFileSync(hold, "held\n"); // the first prompt was read long ago; the next message is held from here on
      const sent = await H.api<{ delivered?: boolean }>("POST", `/runs/${runId}/input`, { line: "and also this one" });
      expect(sent.status).toBe(200);
      await H.waitUntil(() => H.hostRecords(host.id).some((r) => r.k === "cmd" && "msg" in r && r.msg !== undefined && r.msg !== ""), 30_000, "the host to log the sent message");
      const second = H.messagesOf(id).find((m) => m.raw === "and also this one");
      expect(second).toBeDefined();
      expect(second!.state, "sent to the agent, not yet proved read: the window K5 names").toBe("sending");

      await H.killCore(first);
      H.expectRunningWithoutCore(host);
      await H.startCore(env);
      // The new core found the same message in the same state and did not send it again.
      expect(H.messagesOf(id).find((m) => m.id === second!.id)).toMatchObject({ state: "sending", attempts: 1 });
      rmSync(hold, { force: true }); // the agent reads it now
      await H.untilReview(id, 90_000);
      expect(H.messagesOf(id)).toHaveLength(2);
      expect(H.messagesOf(id).find((m) => m.id === second!.id)!.attempts).toBe(1); // sent once; boot did not send it again
      await expectSettledOnce(id, base, host, launches);
      await deleteTask(id);
    },
    170_000,
  );

  // F10: a real `claude` whose host was SIGKILLed lives 20 to 60 s on its own. The stub does the same (60 s here), so the agent can only be gone
  // quickly because the core ended it (section 3.5: SIGTERM, verified), never because the stub left by itself. Its SIGTERM takes 1.5 s, a window in
  // which the next message can race the old claude: rule 5, "a resume of that conversation waits for this to finish". So the next message is
  // sent as soon as the run has left `running`, before anything here has seen the old agent gone.
  const LEFTOVER = { CLAUDE_STUB_EOF_LINGER_MS: "60000", CLAUDE_STUB_TERM_DELAY_MS: "1500" };

  for (const [key, label, coreAlive] of [
    ["K10-alive", "the core is alive", true],
    ["K10-closed", "the core is closed", false],
  ] as const) {
    only(key)(
      `K10: the host is killed mid-turn (${label}): the agent is ended by the core, one terminal run (${coreAlive ? "failed, card Blocked" : "orphaned, card Ready"}), no duplicate, and the next message resumes the conversation once the old agent is gone`,
      async () => {
        const first = await H.startCore(LEFTOVER);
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
        expect(H.pidAlive(host.agentPid), "the agent outlives its host (F10): nothing but the core's cleanup may end it now").toBe(true);
        if (!coreAlive) await H.startCore(LEFTOVER);

        await H.until(() => H.runsOf(id)[0]!.status !== "running", 90_000, "the run to leave running");
        // Exactly one outcome per variant (plan section 7.2 "Host crash, core alive" and section 3.3 row 8): never a success for a turn that did not finish.
        expect(H.runsOf(id)[0]!.status).toBe(coreAlive ? "failed" : "orphaned");
        expect(await H.columnOf(id)).toBe(coreAlive ? "blocked" : "ready");
        // The next message resumes the same conversation on a new host, and (rule 5) only after the old claude has gone: it is sent now,
        // with no wait for the old agent here, so only the core's own wait keeps the two apart.
        await sendFollowUp(id, 0, "second part");
        await H.until(() => !H.pidAlive(host.agentPid), 40_000, "the agent left behind to be ended (plan section 3.5)");
        // The stub's linger is 60 s: it was ended by the core's SIGTERM, not by its own end of stdin.
        const agentExit = H.claudeStubLog().find((e) => e.dir === "exit" && e.pid === host.agentPid);
        expect(agentExit, "the old agent's exit line").toBeDefined();
        expect(agentExit!.reason).toBe("SIGTERM");
        // The dying agent writes "[Request interrupted by user]" to the transcript when its pipe to the dead host closes, whenever it gets to
        // it (before or after the run settled): that line ends a turn, it never opens one, so no "Claude continued on its own" run opens
        // on the dead host's id (claude-sdk-driver `cannotStartTurn`). The line is awaited as a positive signal, not slept on.
        await H.until(() => H.transcriptHas(id, "[Request interrupted by user]"), 40_000, "the dying agent's interrupt line in the transcript");
        await H.untilReview(id, 90_000);
        // One notification entry (every post carries the task's own id, so the OS entry is replaced): the dead turn's is never "succeeded".
        const kinds = (await H.settledPosts(id)).map((p) => p.kind);
        expect(kinds.length).toBeGreaterThan(1);
        expect(kinds[0]).not.toBe("succeeded");
        expect(kinds.filter((k) => k === "succeeded")).toHaveLength(1); // the resumed turn's
        expect(H.claudeAgentLaunches()).toBe(launches + 2); // the dead turn's and the resumed one: nothing started the turn again
        const runs = H.runsOf(id);
        expect(runs).toHaveLength(2);
        expect(runs[1]!.status).toBe("succeeded");
        expect(runs.map((r) => r.status)).not.toContain("running"); // nothing left running on the dead host
        expect(H.sessionIdOf("claude", runs[1]!.id)).toBe(session);
        const log = H.claudeStubLog();
        const resumedLaunch = log.filter((e) => e.dir === "argv" && e.argv.includes("--input-format") && !e.argv.includes("-p") && e.argv.includes(`--resume=${session}`)).at(-1);
        expect(resumedLaunch, `the resumed agent's start (--resume=${session}); the launches: ${JSON.stringify(log.filter((e) => e.dir === "argv").map((e) => e.argv.filter((a: string) => a.startsWith("--resume") || a.startsWith("--session-id"))))}`).toBeDefined();
        expect(resumedLaunch!.t, "the resumed agent started only after the old one had exited").toBeGreaterThanOrEqual(agentExit!.t);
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
