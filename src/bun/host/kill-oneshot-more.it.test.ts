// T80a, more cases (docs/plans/agent-host-claude-sdk.md section 5, case ledger: "Core crash x cells C, D, F of section 7.2" and
// "Second Codex turn with repeated ids is not dropped at boot"): a core is killed for real while a real detached host runs a
// one-shot agent: Codex, Gemini, Copilot and OpenCode 1.x (`opencode run`).
//
// The harness is kill-oneshot.it.test.ts's (kill1-test-util.ts): a separate core (`bun src/bun/headless.ts`) on a temp data
// folder, port and token that gets SIGKILL, a second core that boots on the same folder, the repo's one-shot stubs behind the gate
// of kill1-oneshot-gate-test-util.ts (a prompt with `__kill1_gate_<name>__` holds its output after `__kill1_after_<n>__` lines
// until the test writes the gate file). The four kinds run side by side, one task per kind.
//
//   F   host unknown (section 7.2 "Core crash, reopen" x "Host unknown", section 3.3 row 5): the host is FROZEN (SIGSTOP on the pid
//       its own state file names; its agent keeps running) while the core is killed. The new core boots and cannot ask the host:
//       the registry says unknown (the process is the recorded one, and nothing answers). The run stays `running` (never orphaned
//       on a timeout, never failed), no second agent is started for the prompt, nothing is settled and no notification is posted.
//       Then the host is thawed (SIGCONT), the new core connects (row 5 becomes row 4), the turn finishes, and the rows equal an
//       uninterrupted run apart from the one "reconnecting" note boot writes for an unknown host; one settle, one notification.
//   FU  a follow-up turn (the second run of a conversation, on a new host) is killed mid-turn and finishes while no core runs;
//       the new core replays the second host's log. The agent's own ids restart every turn (Codex `item_0`, plan F36): every row
//       of the second turn is there (none dropped as "already seen" because the first turn had the same ids), none doubled, the
//       first run's rows untouched, one settle per run, one launch per prompt, and the second turn equals an uninterrupted one.
//
// "Nothing happened" is asserted only after a positive signal that the new core booted and handled the run: the boot gate is open
// (`startCore` waits for `GET /tasks`), the run carries the note boot writes for an unknown host, and (macOS) the frozen host's
// socket holds four unanswered connections of the core's client: after each failed attempt the core asked the registry, heard
// "unknown" and tried again, for more than 15 s, longer than any clock that applies to a reattach. Signals go only to pids this
// test's own cores started, read back from the host's own state file, after their command line is checked against this data folder
// and host id; a frozen host is always thawed (finally, and afterEach).
//
// The FU case lets the second turn END while no core runs, so the rows after the kill reach the database only through the replay
// (a filter that dropped them would leave a hole); Copilot and OpenCode also print rows before the kill that the first core saved and
// the replay feeds again (a replay that saved them again would double them).
//
// Windows is skipped, as in kill-oneshot.it.test.ts: the stubs, the shims and the signals are POSIX.

const WINDOWS_SKIP = process.platform === "win32";

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createKill1Harness } from "./kill1-test-util.ts";

// 4551 (the port this file was planned with) is server-blob.test.ts's: a port no other test file names.
const H = await createKill1Harness({ prefix: "k1m-", port: 4557 });
const { readHostState } = await import("./registry.ts");
const { encodeCoreMessage, HOST_PROTOCOL, parseEndpoint } = await import("./protocol.ts");

afterEach(async () => {
  thawAll(); // a case that failed while a host was frozen: thawed before the cores go and the leak check runs
  await H.afterCase();
});
afterAll(() => H.afterFile());

const KINDS = ["codex", "gemini", "copilot", "opencode"] as const;
type Kind = (typeof KINDS)[number];
type Host = { id: string; hostPid: number; agentPid: number };

interface Fleet {
  tasks: Record<Kind, string>;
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

/** What names a fleet's first prompt for `kind` in the stub's invocation log. */
const promptOf = (fleet: Fleet, kind: Kind): string => `work-${kind} __kill1_gate_${fleet.gate}__`;
/** The follow-up line of a task (gate `gate`, held after two lines), the same shape in the baseline and in the case. */
const followUpLine = (kind: Kind, gate: string): string => `second-${kind} __kill1_gate_${gate}__ __kill1_after_2__`;
const followUpNeedle = (kind: Kind, gate: string): string => `second-${kind} __kill1_gate_${gate}__`;

/** The host of each task's run `runIndex`, with its agent launched, its message delivered and `lines` output lines in the host's log. */
async function untilLive(fleet: Fleet, lines: number, runIndex = 0): Promise<Record<Kind, Host>> {
  const hosts = {} as Record<Kind, Host>;
  for (const kind of KINDS) {
    hosts[kind] = await H.untilHostWithAgent(fleet.tasks[kind], runIndex);
    await H.until(() => H.hostRecords(hosts[kind].id).filter((r) => r.k === "out").length >= lines, 30_000, `${kind}: ${lines} output lines in the host's log`);
    // The host writes its log before the core has heard of it, so the core may still have to note the message as delivered.
    await H.until(() => H.messagesOf(fleet.tasks[kind]).every((m) => m.state === "delivered"), 30_000, `${kind}: the message noted as delivered`);
  }
  return hosts;
}

async function removeFleet(fleet: Fleet): Promise<void> {
  for (const kind of KINDS) expect([200, 204]).toContain((await H.api("DELETE", `/tasks/${fleet.tasks[kind]}`)).status);
}

/** The next message of a task: its follow-up turn (a second run that resumes the conversation) on a fresh host. */
async function sendFollowUp(taskId: string, kind: Kind, line: string): Promise<void> {
  const runs = H.runsOf(taskId);
  // Copilot resumes only a session whose folder exists under COPILOT_HOME (the real CLI makes it; the stub does not).
  if (kind === "copilot") mkdirSync(path.join(H.COPILOT_HOME, "session-state", H.sessionIdOf("copilot", runs[0]!.id)!), { recursive: true });
  const sent = await H.api<{ delivered?: boolean }>("POST", `/runs/${runs[0]!.id}/input`, { line });
  expect(sent.status).toBe(200);
  expect(sent.json.delivered).toBe(true);
  await H.until(() => H.runsOf(taskId).length === 2, 30_000, `${kind}: the follow-up run`);
}

// -- the uninterrupted run these cases are compared with -----------------------------------------------------------------

interface Baseline {
  /** The first turn alone (`outcomeOf(id)` with one run). */
  first: Record<Kind, unknown>;
  /** The follow-up turn alone (`outcomeOf(id, 1)`). */
  follow: Record<Kind, unknown>;
  /** Both turns (`outcomeOf(id)` with two runs). */
  whole: Record<Kind, unknown>;
}
let baseline: Baseline | null = null;

/** The same prompts with no interruption and the gate open from the start, once per file: a first turn, then a follow-up. */
async function uninterrupted(): Promise<Baseline> {
  if (baseline) return baseline;
  H.openGate("open");
  const fleet = await startFleet("base", "open");
  for (const kind of KINDS) await H.untilReview(fleet.tasks[kind]);
  const first = {} as Record<Kind, unknown>;
  const follow = {} as Record<Kind, unknown>;
  const whole = {} as Record<Kind, unknown>;
  for (const kind of KINDS) {
    first[kind] = await H.outcomeOf(fleet.tasks[kind]);
    const o = first[kind] as { runs: Array<{ status: string }>; events: unknown[] };
    expect(o.runs.map((r) => r.status)).toEqual(["succeeded"]);
    expect(o.events.length).toBeGreaterThan(0);
    await sendFollowUp(fleet.tasks[kind], kind, followUpLine(kind, "open"));
  }
  for (const kind of KINDS) {
    await H.untilReview(fleet.tasks[kind]);
    follow[kind] = await H.outcomeOf(fleet.tasks[kind], 1);
    whole[kind] = await H.outcomeOf(fleet.tasks[kind]);
    expect((whole[kind] as { runs: Array<{ status: string }> }).runs.map((r) => r.status)).toEqual(["succeeded", "succeeded"]);
    expect(H.exitRows(fleet.tasks[kind])).toHaveLength(2);
    expect((await H.settledPosts(fleet.tasks[kind])).map((p) => p.kind)).toEqual(["succeeded", "succeeded"]); // one per turn, uninterrupted
  }
  await removeFleet(fleet);
  baseline = { first, follow, whole };
  return baseline;
}

// -- freezing a host -------------------------------------------------------------------------------------------------------

/** Pids this file stopped, with the host id each belongs to; each is thawed exactly once. */
const frozen = new Map<number, string>();

function commandOf(pid: number): string {
  try {
    return execFileSync("/bin/ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 10_000 }).trim();
  } catch {
    return "";
  }
}

/** `T` while a process is stopped (the first letter of `ps -o state=`). */
function stateOf(pid: number): string {
  try {
    return execFileSync("/bin/ps", ["-o", "state=", "-p", String(pid)], { encoding: "utf8", timeout: 10_000 }).trim().slice(0, 1);
  } catch {
    return "";
  }
}

/** Is this pid still the host `hostId` of this data folder (never a reused pid)? */
function isOurHost(pid: number, hostId: string): boolean {
  const cmd = commandOf(pid);
  return cmd.includes(`--id ${hostId}`) && cmd.includes(H.DATA);
}

/** SIGSTOP the host: its pid is read back from its own state file and its command line must name this data folder and the host id. */
function freezeHost(host: Host): void {
  const st = readHostState(H.DATA, host.id);
  expect(st.kind).toBe("ok");
  const pid = st.kind === "ok" ? st.state.host.pid : -1;
  expect(pid).toBe(host.hostPid);
  expect(isOurHost(pid, host.id)).toBe(true);
  frozen.set(pid, host.id);
  process.kill(pid, "SIGSTOP");
}

function thawHost(pid: number): void {
  const hostId = frozen.get(pid);
  if (hostId === undefined) return;
  frozen.delete(pid);
  // A stopped process cannot exit, so a pid still in `frozen` is still the host; checked anyway before the signal.
  if (isOurHost(pid, hostId)) process.kill(pid, "SIGCONT");
}

function thawAll(): void {
  for (const pid of [...frozen.keys()]) thawHost(pid);
}

// -- the host's socket, seen from the OS (macOS) -----------------------------------------------------------------------------
//
// A frozen host accepts nothing, but the kernel still completes a connection to its listening unix socket and keeps it in the
// accept queue with the bytes the client wrote. `netstat -an -f unix` lists each such connection under the socket's path with its
// Recv-Q: the size of the `hello` waiting there. A registry probe's hello (`probe: true`, `afterSeq` the largest integer) is longer
// than the hello of the core's client, so the two are told apart by that size. After the thaw, the host reads every queued hello;
// an accepted connection whose peer is still open (Conn not 0, nothing left unread) is the core's live connection.

const OS_SOCKETS = process.platform === "darwin";

interface QueuedConn {
  recvQ: number;
  peerOpen: boolean;
  listening: boolean;
}

function socketOf(hostId: string): { path: string; probeHelloBytes: number } {
  const st = readHostState(H.DATA, hostId);
  if (st.kind !== "ok") throw new Error(`no state file for host ${hostId}`);
  const ep = parseEndpoint(st.state.endpoint);
  if (!ep || ep.kind !== "unix") throw new Error(`host ${hostId} does not listen on a unix socket (${st.state.endpoint})`);
  const probe = encodeCoreMessage({ t: "hello", v: HOST_PROTOCOL, key: st.state.key, afterSeq: Number.MAX_SAFE_INTEGER, probe: true });
  return { path: ep.path, probeHelloBytes: Buffer.byteLength(probe) };
}

function connectionsOf(sockPath: string): QueuedConn[] {
  const text = execFileSync("/usr/sbin/netstat", ["-an", "-f", "unix"], { encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024 * 1024 });
  const base = `/${path.basename(sockPath)}`;
  const out: QueuedConn[] = [];
  for (const line of text.split("\n")) {
    // Address Type Recv-Q Send-Q Inode Conn Refs Nextref Addr
    const p = line.trim().split(/\s+/);
    if (p.length < 9 || p[1] !== "stream") continue;
    const addr = p.slice(8).join(" ");
    if (addr !== sockPath && !addr.endsWith(base)) continue;
    out.push({ recvQ: Number(p[2]), listening: p[4] !== "0", peerOpen: p[5] !== "0" });
  }
  return out;
}

/** Connections of the core's client (not a registry probe) that the frozen host has not taken: one per attempt. */
function clientAttemptsQueued(sock: { path: string; probeHelloBytes: number }): number {
  return connectionsOf(sock.path).filter((c) => !c.listening && c.recvQ > 0 && c.recvQ < sock.probeHelloBytes).length;
}

/**
 * How many attempts of the core's client the host stays frozen for. Each fails only after the client's hello timeout (5 s), then the
 * client asks the registry and pauses (100 ms growing), so the fourth comes more than 15 s after the first: longer than any clock that
 * applies to a reattach (an ACP replay's 10 s stall, the 15 s a caller waits for a command's acknowledgement). A core that gave the
 * host up on a timer, or whose client stopped on "unknown", is caught while the host is still frozen.
 */
const CLIENT_ATTEMPTS_WHILE_FROZEN = 4;

/** The host took every queued hello and holds an open connection: the core's client is connected. */
function hostHoldsConnection(sock: { path: string }): boolean {
  const conns = connectionsOf(sock.path).filter((c) => !c.listening);
  return conns.every((c) => c.recvQ === 0) && conns.some((c) => c.peerOpen);
}

/** The note boot writes on a run whose host it cannot ask (registry: unknown); it carries the "reconnecting" marker. */
const UNKNOWN_NOTE = /\breconnecting\b/i;
const unknownNotes = (runId: string): string[] => H.eventsOfRun(runId).filter((e) => e.stream === "status" && UNKNOWN_NOTE.test(e.data)).map((e) => e.data);

/** An outcome (`outcomeOf`) without the status rows `drop` names, and how many there were. */
function withoutStatus(outcome: unknown, drop: RegExp): { outcome: unknown; dropped: number } {
  const o = outcome as { events: Array<[string, string | null, string | null]> };
  const keep = o.events.filter((e) => !(e[0] === "status" && drop.test(e[1] ?? "")));
  return { outcome: { ...o, events: keep }, dropped: o.events.length - keep.length };
}

describe.skipIf(WINDOWS_SKIP)("a core killed with SIGKILL: one-shot kinds on a real host (core crash x F, a follow-up turn replayed)", () => {
  test(
    "Core crash x F (host unknown): each host is frozen while the core is killed: the new core keeps the run running, starts no second agent and settles nothing; once the host answers it connects, the turn finishes like an uninterrupted one, one settle and one notification",
    async () => {
      const first = await H.startCore();
      await H.enableHarnesses([...KINDS]);
      const base = await uninterrupted();
      const fleet = await startFleet("kf", "kfg");
      const hosts = await untilLive(fleet, 2);
      const runIds = {} as Record<Kind, string>;
      for (const kind of KINDS) {
        runIds[kind] = H.runsOf(fleet.tasks[kind])[0]!.id;
        expect(H.messagesOf(fleet.tasks[kind]).map((m) => m.state)).toEqual(["delivered"]);
      }
      const sockets = Object.fromEntries(KINDS.map((k) => [k, socketOf(hosts[k].id)])) as Record<Kind, ReturnType<typeof socketOf>>;

      await H.killCore(first);
      try {
        for (const kind of KINDS) {
          H.expectRunningWithoutCore(hosts[kind]);
          freezeHost(hosts[kind]);
        }
        for (const kind of KINDS) await H.until(() => stateOf(hosts[kind].hostPid) === "T", 10_000, `${kind}: the host to be stopped`);

        await H.startCore(); // returns once the boot gate is open: reconcile has handled every running run
        for (const kind of KINDS) {
          // Positive: boot handled the run as "host unknown" (section 3.3 row 5): it wrote its note, not the alive or dead one.
          await H.until(() => unknownNotes(runIds[kind]).length > 0, 30_000, `${kind}: boot's note for a host it cannot ask`).catch((e: Error) => {
            throw new Error(`${e.message} (runs ${JSON.stringify(H.runsOf(fleet.tasks[kind]))}, status rows ${JSON.stringify(H.eventsOfRun(runIds[kind]).filter((r) => r.stream === "status").map((r) => r.data))})`);
          });
        }
        if (OS_SOCKETS) {
          for (const kind of KINDS) {
            // Positive: the core's client failed attempt after attempt (no `ready` from a frozen host), asked the registry each time, heard
            // "unknown" and tried again.
            await H.until(() => clientAttemptsQueued(sockets[kind]) >= CLIENT_ATTEMPTS_WHILE_FROZEN, 60_000, `${kind}: ${CLIENT_ATTEMPTS_WHILE_FROZEN} connection attempts of the core's client on the frozen host`).catch((e: Error) => {
              throw new Error(`${e.message} (queued ${JSON.stringify(connectionsOf(sockets[kind].path))}, runs ${JSON.stringify(H.runsOf(fleet.tasks[kind]))})`);
            });
          }
        }
        for (const kind of KINDS) {
          const id = fleet.tasks[kind];
          expect(stateOf(hosts[kind].hostPid)).toBe("T"); // still frozen: everything below was decided without the host
          expect(H.pidAlive(hosts[kind].agentPid)).toBe(true);
          expect(H.runsOf(id).map((r) => [r.id, r.status, r.hostId])).toEqual([[runIds[kind], "running", hosts[kind].id]]); // never orphaned, never failed
          expect(await H.columnOf(id)).toBe("running");
          expect(H.messagesOf(id).map((m) => [m.state, m.attempts])).toEqual([["delivered", 1]]);
          expect(H.oneshotLaunchesOf(promptOf(fleet, kind))).toBe(1); // no second agent for the prompt
          expect(H.exitRows(id)).toEqual([]); // nothing settled
          expect(H.notifierPosts(id)).toEqual([]); // nothing announced
          expect(unknownNotes(runIds[kind])).toHaveLength(1);
          expect(H.reattachNotices(id)).toEqual([]); // neither "reconnected" (alive) nor "reading what the host logged" (dead)
        }
      } finally {
        thawAll();
      }

      // The host answers again: the new core connects to it (row 5 becomes row 4), and only then does the turn go on.
      if (OS_SOCKETS) {
        for (const kind of KINDS) await H.until(() => hostHoldsConnection(sockets[kind]), 45_000, `${kind}: the thawed host to hold the core's connection`);
      }
      for (const kind of KINDS) expect(H.runsOf(fleet.tasks[kind])[0]!.status).toBe("running");
      H.openGate("kfg");
      for (const kind of KINDS) await H.untilReview(fleet.tasks[kind]);
      for (const kind of KINDS) {
        const id = fleet.tasks[kind];
        const got = withoutStatus(await H.outcomeOf(id), UNKNOWN_NOTE);
        expect(got.dropped).toBe(1); // boot's one note, and nothing else differs from an uninterrupted run
        expect(got.outcome).toEqual(base.first[kind]);
        expect(H.reattachNotices(id)).toEqual([]);
        expect(H.exitRows(id)).toHaveLength(1); // one settle
        expect(H.runsOf(id).map((r) => [r.id, r.status, r.hostId])).toEqual([[runIds[kind], "succeeded", hosts[kind].id]]);
        expect(H.oneshotLaunchesOf(promptOf(fleet, kind))).toBe(1);
        expect((await H.settledPosts(id)).map((p) => p.kind)).toEqual(["succeeded"]); // one notification
      }
      await removeFleet(fleet);
    },
    170_000,
  );

  test(
    "a follow-up turn killed mid-turn and finished while no core runs: the new core replays the second host's log; every row of the second turn is there once although its ids repeat the first turn's, the first run is untouched, one settle per run, one launch per prompt",
    async () => {
      const first = await H.startCore();
      await H.enableHarnesses([...KINDS]);
      const base = await uninterrupted();

      // The first turn ends normally under the first core.
      H.openGate("fua");
      const fleet = await startFleet("fu", "fua");
      for (const kind of KINDS) await H.untilReview(fleet.tasks[kind]);
      const firstRun = {} as Record<Kind, { id: string; hostId: string | null; rows: ReturnType<typeof H.eventsOfRun> }>;
      for (const kind of KINDS) {
        const id = fleet.tasks[kind];
        expect(await H.outcomeOf(id)).toEqual(base.first[kind]);
        const run = H.runsOf(id)[0]!;
        firstRun[kind] = { id: run.id, hostId: run.hostId, rows: H.eventsOfRun(run.id) };
        expect(firstRun[kind].rows.length).toBeGreaterThan(0);
      }

      // The follow-up turn: a new run on a new host, held by its gate after two lines.
      for (const kind of KINDS) await sendFollowUp(fleet.tasks[kind], kind, followUpLine(kind, "fub"));
      const hosts = await untilLive(fleet, 2, 1);
      const secondRunIds = {} as Record<Kind, string>;
      for (const kind of KINDS) {
        const runs = H.runsOf(fleet.tasks[kind]);
        secondRunIds[kind] = runs[1]!.id;
        expect(runs.map((r) => r.status)).toEqual(["succeeded", "running"]);
        expect(hosts[kind].id).not.toBe(firstRun[kind].hostId); // one host per turn
        expect(H.messagesOf(fleet.tasks[kind]).map((m) => m.state)).toEqual(["delivered", "delivered"]);
      }

      await H.killCore(first);
      H.openGate("fub"); // the rest of the second turn happens while no core runs: only the replay can bring it in
      for (const kind of KINDS) {
        await H.until(() => H.hostRecords(hosts[kind].id).some((r) => r.k === "exit"), 30_000, `${kind}: the second host to log the end of the turn`);
        expect(H.runsOf(fleet.tasks[kind])[1]!.status).toBe("running");
        expect(H.notifierPosts(fleet.tasks[kind]).map((p) => p.kind)).toEqual(["succeeded"]); // the first turn's only
      }
      // The premise: the agent's own item ids of the second turn repeat the first turn's (they restart at item_0 every turn).
      expect(H.hostRecords(hosts.codex.id).some((r) => r.k === "out" && r.line.includes('"id":"item_0"'))).toBe(true);

      await H.startCore();
      for (const kind of KINDS) await H.untilReview(fleet.tasks[kind]);
      for (const kind of KINDS) {
        const id = fleet.tasks[kind];
        const runs = H.runsOf(id);
        expect(runs.map((r) => [r.id, r.status])).toEqual([[firstRun[kind].id, "succeeded"], [secondRunIds[kind], "succeeded"]]);
        expect(runs[1]!.hostId).toBe(hosts[kind].id);
        // Every row of the second turn, once, as in the uninterrupted follow-up; and the whole conversation as uninterrupted.
        expect(await H.outcomeOf(id, 1)).toEqual(base.follow[kind]);
        expect(await H.outcomeOf(id)).toEqual(base.whole[kind]);
        const keys = H.eventsOfRun(secondRunIds[kind]).map((e) => e.lineUuid).filter((k): k is string => k !== null);
        expect(new Set(keys).size).toBe(keys.length); // nothing doubled
        expect(H.reattachNotices(id).length).toBeGreaterThanOrEqual(1); // the new core said it read the host's log
        // The first run is untouched: the same rows, byte for byte, and its one settle.
        expect(H.eventsOfRun(firstRun[kind].id)).toEqual(firstRun[kind].rows);
        expect(H.eventsOfRun(firstRun[kind].id).filter((e) => e.stream === "status" && e.data.startsWith("exit:"))).toHaveLength(1);
        expect(H.eventsOfRun(secondRunIds[kind]).filter((e) => e.stream === "status" && e.data.startsWith("exit:"))).toHaveLength(1);
        expect(H.oneshotLaunchesOf(promptOf(fleet, kind))).toBe(1);
        expect(H.oneshotLaunchesOf(followUpNeedle(kind, "fub"))).toBe(1);
        expect((await H.settledPosts(id)).map((p) => p.kind)).toEqual(["succeeded", "succeeded"]); // one per turn
      }
      await removeFleet(fleet);
    },
    170_000,
  );
});
