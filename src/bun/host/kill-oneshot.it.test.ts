// T80a (docs/plans/agent-host-claude-sdk.md section 3.3, section 5 ledger K1, K2, K4, K5, K10, K11): a core is killed for real
// while a real detached host runs a one-shot agent: Codex, Gemini, Copilot and OpenCode 1.x (`opencode run`).
//
// Like kill.it.test.ts (which does Claude), the core is a separate process, `bun src/bun/headless.ts`, on a temp data folder,
// port and token, and it gets SIGKILL; a second core then boots on the same folder. The agent is the repo's one-shot stub
// (src/bun/fixtures/oneshot) behind kill1-oneshot-gate-test-util.ts, which holds the stub's output until the test writes a gate
// file: "mid-turn" is a state the test controls with a positive signal, not a sleep. The four kinds run side by side in one
// pair of cores (one task per kind), so each case boots two cores once, not eight times.
//
// Every case ends by comparing each task with the same stub run UNINTERRUPTED, with the gate open from the start: same runs,
// same rows in the same order with the same ids (the run's own id, session ids and uuids made neutral), same messages, same
// card, exactly one `exit:` settle row, one agent launch per prompt and one notification.
//
//   K1  mid-turn kill: the host and its agent keep running, the new core reattaches the run, the turn finishes, one settle
//   K2  the turn finishes while no core is running: the new core settles it from the host's log, once
//   K4  kill before the agent has printed anything (no session id yet): one run, one delivery, the id found on replay
//   K5  kill between the send (the host started the agent with the prompt) and the core recording the delivery: delivered once
//   K10 the host is killed, the core alive and the core closed: the agent's leftovers end, one terminal run, no duplicate, next message resumes
//   K11 quit with "keep", reopen: the turn survives the quit and finishes under the new core
//
// Windows is skipped: the host tests, the stubs (`#!/usr/bin/env bun` scripts behind a `#!/bin/sh` shim) and the signals are POSIX;
// the Windows rows of these cases are T86's (packaged, `windows-latest`).

const WINDOWS_SKIP = process.platform === "win32";

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createKill1Harness } from "./kill1-test-util.ts";

const H = await createKill1Harness({ prefix: "k1o-", port: 4547 });

afterEach(() => H.afterCase());
afterAll(() => H.afterFile());

const KINDS = ["codex", "gemini", "copilot", "opencode"] as const;
type Kind = (typeof KINDS)[number];

interface Fleet {
  /** One task per kind. */
  tasks: Record<Kind, string>;
  /** The gate name every prompt of the fleet carries: with the kind it names the prompt in the stub's invocation log. */
  gate: string;
}

/** One task per kind, started together. `after` is how many output lines the agent prints before its gate holds the rest. */
async function startFleet(title: string, gate: string, after = 2): Promise<Fleet> {
  const tasks = {} as Record<Kind, string>;
  for (const kind of KINDS) {
    tasks[kind] = await H.createTask({ title: `${title} ${kind}`, prompt: `work-${kind} __kill1_gate_${gate}__ __kill1_after_${after}__`, agent: kind });
  }
  await Promise.all(KINDS.map((kind) => H.startTask(tasks[kind])));
  return { tasks, gate };
}

/** What names the fleet's prompt for `kind` in the stub's invocation log. */
const promptOf = (fleet: Fleet, kind: Kind): string => `work-${kind} __kill1_gate_${fleet.gate}__`;

/** The host of each task, waited for with its agent launched, its message delivered and the first lines of its output in the host's log. */
async function untilLive(fleet: Fleet, lines: number): Promise<Record<Kind, { id: string; hostPid: number; agentPid: number }>> {
  const hosts = {} as Record<Kind, { id: string; hostPid: number; agentPid: number }>;
  for (const kind of KINDS) {
    hosts[kind] = await H.untilHostWithAgent(fleet.tasks[kind]);
    await H.until(() => H.hostRecords(hosts[kind].id).filter((r) => r.k === "out").length >= lines, 30_000, `${kind}: ${lines} output lines in the host's log`);
    // The host writes its log before the core has heard of it, so the core may still have to note the message as delivered.
    await H.until(() => H.messagesOf(fleet.tasks[kind]).every((m) => m.state === "delivered"), 30_000, `${kind}: the message noted as delivered`);
  }
  return hosts;
}

async function removeFleet(fleet: Fleet): Promise<void> {
  for (const kind of KINDS) expect([200, 204]).toContain((await H.api("DELETE", `/tasks/${fleet.tasks[kind]}`)).status);
}

/** The next message of a task: its follow-up turn (a second run, resuming the same conversation) on a fresh host. */
async function sendFollowUp(taskId: string, kind: Kind, runIndex: number): Promise<void> {
  const runs = H.runsOf(taskId);
  // Copilot resumes only a session whose folder exists under COPILOT_HOME (the real CLI makes it; the stub does not).
  if (kind === "copilot") mkdirSync(path.join(H.COPILOT_HOME, "session-state", H.sessionIdOf("copilot", runs[runIndex]!.id)!), { recursive: true });
  const sent = await H.api<{ delivered?: boolean; runId?: string }>("POST", `/runs/${runs[runIndex]!.id}/input`, { line: `second-${kind} __kill1_gate_open__` });
  expect(sent.status).toBe(200);
  expect(sent.json.delivered).toBe(true);
  await H.until(() => H.runsOf(taskId).length === runIndex + 2, 30_000, `${kind}: the follow-up run`);
}

/** The outcome of the same prompts with no interruption and the gate open from the start, once per file: the first turn, and the follow-up turn. */
let baseline: { first: Record<Kind, unknown>; follow: Record<Kind, unknown> } | null = null;
async function uninterruptedBoth(): Promise<{ first: Record<Kind, unknown>; follow: Record<Kind, unknown> }> {
  if (baseline) return baseline;
  H.openGate("open");
  const fleet = await startFleet("base", "open");
  for (const kind of KINDS) await H.untilReview(fleet.tasks[kind]);
  const first = {} as Record<Kind, unknown>;
  const follow = {} as Record<Kind, unknown>;
  for (const kind of KINDS) {
    first[kind] = await H.outcomeOf(fleet.tasks[kind]);
    const o = first[kind] as { runs: Array<{ status: string }>; events: unknown[] };
    expect(o.runs.map((r) => r.status)).toEqual(["succeeded"]);
    expect(o.events.length).toBeGreaterThan(0);
    await sendFollowUp(fleet.tasks[kind], kind, 0);
  }
  for (const kind of KINDS) {
    await H.untilReview(fleet.tasks[kind]);
    follow[kind] = await H.outcomeOf(fleet.tasks[kind], 1);
    expect((follow[kind] as { runs: Array<{ status: string }> }).runs.map((r) => r.status)).toEqual(["succeeded"]);
  }
  await removeFleet(fleet);
  baseline = { first, follow };
  return baseline;
}
async function uninterrupted(): Promise<Record<Kind, unknown>> {
  return (await uninterruptedBoth()).first;
}

/** The same checks for every kind after an interrupted case: the outcome equals the uninterrupted one, nothing doubled. */
async function expectSameAsUninterrupted(fleet: Fleet, hostIds: Record<Kind, string>): Promise<void> {
  const base = await uninterrupted();
  for (const kind of KINDS) {
    const id = fleet.tasks[kind];
    expect(await H.outcomeOf(id)).toEqual(base[kind]);
    expect(H.exitRows(id)).toHaveLength(1); // one settle
    expect(H.runsOf(id)).toHaveLength(1); // one run for the one start
    expect(H.runsOf(id)[0]!.hostId).toBe(hostIds[kind]);
    expect(H.oneshotLaunchesOf(promptOf(fleet, kind))).toBe(1); // the prompt reached an agent once, never twice
    expect((await H.settledPosts(id)).map((p) => p.kind)).toEqual(["succeeded"]); // one notification
  }
}

describe.skipIf(WINDOWS_SKIP)("a core killed with SIGKILL: one-shot kinds on a real host (K1 K2 K4 K5 K10 K11)", () => {
  test(
    "K1: kill mid-turn: host and agent keep running, the new core reattaches each run, the turn finishes, one settle and one notification",
    async () => {
      const first = await H.startCore();
      await H.enableHarnesses([...KINDS]);
      await uninterrupted();
      const fleet = await startFleet("k1", "k1g");
      const hosts = await untilLive(fleet, 2);
      const runIds = {} as Record<Kind, string>;
      for (const kind of KINDS) {
        runIds[kind] = H.runsOf(fleet.tasks[kind])[0]!.id;
        expect(H.messagesOf(fleet.tasks[kind]).map((m) => m.state)).toEqual(["delivered"]); // `launched` was seen before the kill
      }

      await H.killCore(first);
      for (const kind of KINDS) H.expectRunningWithoutCore(hosts[kind]);
      for (const kind of KINDS) expect(H.notifierPosts(fleet.tasks[kind])).toEqual([]); // the first core never saw the end

      await H.startCore();
      for (const kind of KINDS) {
        const runs = H.runsOf(fleet.tasks[kind]);
        expect(runs.map((r) => r.id)).toEqual([runIds[kind]]);
        expect(runs[0]!.status).toBe("running"); // reattached, not orphaned: the gate is still closed
        expect(await H.columnOf(fleet.tasks[kind])).toBe("running");
        H.expectRunningWithoutCore(hosts[kind]);
        expect(H.oneshotLaunchesOf(promptOf(fleet, kind))).toBe(1); // reattaching started no second agent
      }

      H.openGate("k1g");
      for (const kind of KINDS) await H.untilReview(fleet.tasks[kind]);
      for (const kind of KINDS) expect(H.runsOf(fleet.tasks[kind])[0]!.status).toBe("succeeded");
      await expectSameAsUninterrupted(fleet, Object.fromEntries(KINDS.map((k) => [k, hosts[k].id])) as Record<Kind, string>);
      for (const kind of KINDS) expect(H.reattachNotices(fleet.tasks[kind]).length).toBeGreaterThanOrEqual(1); // the new core said so, as a status row
      await removeFleet(fleet);
    },
    170_000,
  );

  for (const [label, extraEnv, gateName] of [
    ["the core is a plain core", {}, "k2a"],
    ["the core is the background (login-item) core", { AGETOR_LAUNCHED_BY: "login-item" }, "k2b"],
  ] as const) {
    test(
      `K2: the turn finishes while no core runs (${label}): the new core settles it from the host's log with the real result, once, one notification`,
      async () => {
        const first = await H.startCore();
        await H.enableHarnesses([...KINDS]);
        await uninterrupted();
        const fleet = await startFleet("k2", gateName);
        const hosts = await untilLive(fleet, 2);

        await H.killCore(first);
        H.openGate(gateName); // the agent finishes with nobody listening
        for (const kind of KINDS) {
          await H.until(() => H.hostRecords(hosts[kind].id).some((r) => r.k === "exit"), 30_000, `${kind}: the host to log the end of the turn while no core runs`);
          const records = H.hostRecords(hosts[kind].id);
          expect(records.filter((r) => r.k === "launched")).toHaveLength(1);
          expect(records.filter((r) => r.k === "exit")).toHaveLength(1);
          expect(H.runsOf(fleet.tasks[kind])[0]!.status).toBe("running"); // nobody has settled it: there is no core
          expect(H.notifierPosts(fleet.tasks[kind])).toEqual([]);
        }

        await H.startCore(extraEnv);
        for (const kind of KINDS) await H.untilReview(fleet.tasks[kind]);
        for (const kind of KINDS) expect(H.runsOf(fleet.tasks[kind])[0]!.status).toBe("succeeded"); // the real result, not an orphan
        await expectSameAsUninterrupted(fleet, Object.fromEntries(KINDS.map((k) => [k, hosts[k].id])) as Record<Kind, string>);
        await removeFleet(fleet);
      },
      170_000,
    );
  }

  test(
    "K4: kill before the agent has printed anything (no session id yet): one run, one delivery, the id is found when the log is replayed",
    async () => {
      const first = await H.startCore();
      await H.enableHarnesses([...KINDS]);
      await uninterrupted();
      const fleet = await startFleet("k4", "k4g", 0); // the gate holds even the first line
      const hosts = await untilLive(fleet, 0);
      const runIds = {} as Record<Kind, string>;
      for (const kind of KINDS) {
        runIds[kind] = H.runsOf(fleet.tasks[kind])[0]!.id;
        expect(H.hostRecords(hosts[kind].id).filter((r) => r.k === "out")).toEqual([]); // nothing printed: no thread or session line yet
        if (kind === "codex" || kind === "opencode") expect(H.sessionIdOf(kind, runIds[kind])).toBeNull(); // these CLIs name their conversation in their output
      }

      await H.killCore(first);
      for (const kind of KINDS) H.expectRunningWithoutCore(hosts[kind]);
      await H.startCore();
      for (const kind of KINDS) {
        expect(H.runsOf(fleet.tasks[kind]).map((r) => [r.id, r.status])).toEqual([[runIds[kind], "running"]]);
        expect(H.oneshotLaunchesOf(promptOf(fleet, kind))).toBe(1); // no second agent for the same prompt
      }

      H.openGate("k4g");
      for (const kind of KINDS) await H.untilReview(fleet.tasks[kind]);
      for (const kind of KINDS) {
        expect(H.sessionIdOf(kind, runIds[kind])).not.toBeNull(); // saved as the replay met it
      }
      await expectSameAsUninterrupted(fleet, Object.fromEntries(KINDS.map((k) => [k, hosts[k].id])) as Record<Kind, string>);
      await removeFleet(fleet);
    },
    170_000,
  );

  for (const kind of KINDS) {
    test(
      `K5 ${kind}: kill after the host started the agent with the prompt and before the core recorded the delivery: delivered once, never sent again`,
      async () => {
        const first = await H.startCore();
        await H.enableHarnesses([...KINDS]);
        await uninterrupted();
        // No host of an earlier case may still be in the folder: the first `.json` that appears is this task's.
        await H.until(() => H.readdirSync(H.hostsDirPath).length === 0, 30_000, "the hosts folder to be empty");
        const gate = `k5${kind}`;
        const id = await H.createTask({ title: `k5 ${kind}`, prompt: `work-${kind} __kill1_gate_${gate}__ __kill1_after_2__`, agent: kind });
        const starting = H.startTask(id).catch(() => undefined); // the core is frozen under this request
        // Freeze the core the moment the host's state file exists: the run and its message (`sending`) are saved, the host is up and
        // is about to start the agent (it logs `starting`, then `launched` after reading the agent's identity), and this core has
        // not connected to it yet, so it cannot see the `launched` record.
        for (;;) {
          if (H.readdirSync(H.hostsDirPath).some((n) => n.endsWith(".json"))) break;
          await Bun.sleep(1);
        }
        process.kill(first.pid, "SIGSTOP"); // the harness's own child (Bun's `proc.kill("SIGSTOP")` does not stop it)
        // The host does not need the core: it starts the agent with the prompt and logs `launched`.
        const run = H.runsOf(id)[0]!; // saved with its message before the host was launched; it does not name its host yet
        expect(H.runsOf(id)).toHaveLength(1);
        const host = await H.untilHostWithAgent(id);
        await H.until(() => H.hostRecords(host.id).filter((r) => r.k === "out").length >= 2, 30_000, "the agent's first lines in the host's log");
        // The window: the agent has the prompt, the core has not recorded it.
        expect(H.messagesOf(id).map((m) => m.state)).toEqual(["sending"]);
        expect(H.oneshotLaunchesOf(`work-${kind} __kill1_gate_${gate}__`)).toBe(1);

        await H.killCore(first); // SIGKILL reaches a stopped process
        await starting;
        H.expectRunningWithoutCore(host);

        await H.startCore();
        await H.until(() => H.messagesOf(id)[0]?.state === "delivered", 30_000, "the replayed `launched` to mark the message delivered");
        const message = H.messagesOf(id)[0]!;
        expect(message.deliveredRunId).toBe(run.id);
        expect(message.attempts).toBeLessThanOrEqual(1); // sent once; boot did not send it again
        expect(H.runsOf(id).map((r) => r.id)).toEqual([run.id]);
        expect(H.oneshotLaunchesOf(`work-${kind} __kill1_gate_${gate}__`)).toBe(1); // never a second agent for the prompt

        H.openGate(gate);
        await H.untilReview(id);
        // The same as an uninterrupted run, the informational `started — isolation: ...` row included: the core that started the
        // run queues it before the launch, so it is saved before that core dies and ahead of the agent's first line.
        const base = (await uninterrupted())[kind] as { events: Array<[string, string, string | null]> };
        const startedRow = (e: [string, string, string | null]): boolean => e[0] === "status" && e[1].startsWith("started \u2014 isolation");
        expect(base.events.filter(startedRow)).toHaveLength(1);
        expect(await H.outcomeOf(id)).toEqual(base);
        expect(H.exitRows(id)).toHaveLength(1);
        expect(H.oneshotLaunchesOf(`work-${kind} __kill1_gate_${gate}__`)).toBe(1);
        expect((await H.settledPosts(id)).map((p) => p.kind)).toEqual(["succeeded"]);
        expect([200, 204]).toContain((await H.api("DELETE", `/tasks/${id}`)).status);
      },
      120_000,
    );
  }

  test(
    "K11: quit with the tasks kept, reopen: the host and agent survive the quit, the new core reattaches, the turn finishes, same rows as an uninterrupted run",
    async () => {
      const first = await H.startCore();
      await H.enableHarnesses([...KINDS]);
      await uninterrupted();
      const fleet = await startFleet("k11", "k11g");
      const hosts = await untilLive(fleet, 2);
      const runIds = {} as Record<Kind, string>;
      for (const kind of KINDS) runIds[kind] = H.runsOf(fleet.tasks[kind])[0]!.id;

      await H.quitCore(first); // POST /daemon/shutdown: the same path as "Quit, keep" and `agetor daemon stop`
      expect(first.proc.exitCode).not.toBeNull();
      for (const kind of KINDS) {
        H.expectRunningWithoutCore(hosts[kind]);
        expect(H.runsOf(fleet.tasks[kind]).map((r) => [r.id, r.status])).toEqual([[runIds[kind], "running"]]); // the quit cancelled and orphaned nothing
        expect(H.messagesOf(fleet.tasks[kind]).map((m) => m.state)).toEqual(["delivered"]);
        expect(H.notifierPosts(fleet.tasks[kind])).toEqual([]);
      }

      await H.startCore();
      for (const kind of KINDS) {
        expect(H.runsOf(fleet.tasks[kind]).map((r) => [r.id, r.status])).toEqual([[runIds[kind], "running"]]);
        expect(await H.columnOf(fleet.tasks[kind])).toBe("running");
        H.expectRunningWithoutCore(hosts[kind]);
      }
      H.openGate("k11g");
      for (const kind of KINDS) await H.untilReview(fleet.tasks[kind]);
      await expectSameAsUninterrupted(fleet, Object.fromEntries(KINDS.map((k) => [k, hosts[k].id])) as Record<Kind, string>);
      for (const kind of KINDS) expect(H.reattachNotices(fleet.tasks[kind]).length).toBeGreaterThanOrEqual(1);
      await removeFleet(fleet);
    },
    170_000,
  );

  for (const [label, coreAlive] of [
    ["the core is alive", true],
    ["the core is closed", false],
  ] as const) {
    test(
      `K10: the host is killed mid-turn (${label}): the agent's leftovers end, one terminal run, no duplicate, one notification, and the next message resumes the conversation`,
      async () => {
        const first = await H.startCore();
        await H.enableHarnesses([...KINDS]);
        const base = await uninterruptedBoth();
        const gate = coreAlive ? "k10a" : "k10b";
        const fleet = await startFleet("k10", gate);
        const hosts = await untilLive(fleet, 2);
        const runIds = {} as Record<Kind, string>;
        const sessions = {} as Record<Kind, string>;
        for (const kind of KINDS) {
          runIds[kind] = H.runsOf(fleet.tasks[kind])[0]!.id;
          await H.until(() => H.sessionIdOf(kind, runIds[kind]) !== null, 20_000, `${kind}: the conversation id on the run row`);
          sessions[kind] = H.sessionIdOf(kind, runIds[kind])!;
        }

        if (!coreAlive) await H.killCore(first);
        for (const kind of KINDS) await H.killHost(hosts[kind].id); // SIGKILL: no record, no `exit`, the agent is left behind
        if (!coreAlive) await H.startCore();

        for (const kind of KINDS) {
          const id = fleet.tasks[kind];
          // A core that is alive learns of it by the closed connection; a core that boots, from the registry (plan section 3.3 row 8). Never `succeeded`.
          await H.until(() => H.runsOf(id)[0]!.status !== "running", 60_000, `${kind}: the run to leave running`);
          const run = H.runsOf(id)[0]!;
          if (coreAlive) {
            expect([run.status, run.exitCode, await H.columnOf(id)]).toEqual(["failed", 1, "blocked"]);
            expect(H.eventsOfRun(run.id).filter((e) => e.stream === "status" && e.data === `session ended: ${kind} host stopped unexpectedly \u2014 task blocked`)).toHaveLength(1);
            expect(H.exitRows(id)).toEqual(["exit:1"]);
          } else {
            expect([run.status, await H.columnOf(id)]).toEqual(["orphaned", "ready"]);
            expect(H.eventsOfRun(run.id).filter((e) => e.stream === "status" && e.data === "orphaned \u2014 the agent host stopped while Agetor was closed")).toHaveLength(1);
          }
          await H.until(() => !H.pidAlive(hosts[kind].agentPid), 30_000, `${kind}: the agent left behind to be ended`); // plan section 3.5
          expect(H.runsOf(id)).toHaveLength(1); // no second run for one start
          expect(H.messagesOf(id).map((m) => m.state)).toEqual(["delivered"]);
          expect(H.oneshotLaunchesOf(promptOf(fleet, kind))).toBe(1); // nothing started the prompt again
          // One notification entry per task (every post carries the task's own id, so the OS entry is replaced, never stacked): a core that
          // watched the host die posts "session-ended" and, for the failed run, "failed" over it (the policy's two events); a core that found
          // out on boot posts only "failed" for the orphaned run. Never "succeeded".
          const kinds = (await H.settledPosts(id)).map((p) => p.kind);
          if (coreAlive) expect(kinds.sort()).toEqual(["failed", "session-ended"]);
          else expect(kinds).toEqual(["failed"]);
        }

        // The next message resumes the same conversation on a new host, and the turn is the same as the uninterrupted second turn.
        for (const kind of KINDS) await sendFollowUp(fleet.tasks[kind], kind, 0);
        for (const kind of KINDS) {
          const id = fleet.tasks[kind];
          await H.untilReview(id);
          expect(H.runsOf(id).map((r) => r.status)).toEqual([coreAlive ? "failed" : "orphaned", "succeeded"]);
          expect(H.sessionIdOf(kind, H.runsOf(id)[1]!.id)).toBe(sessions[kind]);
          expect(await H.outcomeOf(id, 1)).toEqual(base.follow[kind]);
        }
        await removeFleet(fleet);
      },
      170_000,
    );
  }
});
