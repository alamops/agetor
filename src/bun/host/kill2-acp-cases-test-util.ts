// T80b (the cases; the three test files kill-acp.it.test.ts, kill-acp-fx.it.test.ts and kill-acp-antigravity.it.test.ts each run them for one kind on a port of their own, so each file stays inside the 180 s unit limit)
// T80b (docs/plans/agent-host-claude-sdk.md section 5, case ledger K1 to K5, K10, K11): a core is killed for real while an ACP
// agent (Cursor, fx, Antigravity) runs on a real detached host.
//
// A SEPARATE core process (`bun src/bun/headless.ts`, a temp data folder, never ~/.agetor) runs a task of each kind against the
// repo's own fake ACP agents (fixtures/cursor, fixtures/fx, fixtures/antigravity: never the real agy). The core gets SIGKILL (or
// a quit that keeps the tasks, K11), a second core boots on the same folder, port and token, replays the host's log from record 1
// and goes live (section 3.1, 3.3 row 4). The expectation is never written by hand: the same stub with the same prompt is run
// UNINTERRUPTED first, in the same file, and the rows the killed run leaves (saved events with their dedup keys, runs, messages)
// must equal it, apart from the one breadcrumb a reconnect adds. Same ids, no duplicate, one launch, one delivery, one notification.
//
// The stubs end a turn by themselves a moment after the prompt. To hold a turn open for as long as a case needs, with no timer, the
// host runs `kill2-gate-agent-test-util.ts` in front of the stub: it passes every line through and holds back only the answer to a
// `session/prompt` (or, K4, to `session/new`: the agent has no session id yet) until the test creates a file.
//
//   K1   mid-turn kill: host and agent keep running, the new core reattaches the same run, one settle, one notification
//   K2   the turn ends while no core is there: the new core settles it from the host's log with the real result, once
//   K3   an open question (Cursor, Antigravity) or permission request (fx): the new core makes the same card again, the answer
//        reaches the agent once and continues the SAME turn
//   K4   kill before the agent gave a session id: the handshake goes on, one run, one launch, one delivery (and a race variant
//        that kills the moment the host appears)
//   K5   kill between the host's send of the prompt and the core's acknowledgement (the write lock of the database is held, so
//        the message is `sending` while the host's log already shows it sent): delivered once, never sent again
//   K10  the host is killed: with the core alive (leftovers ended, run failed, card Blocked, the next message resumes) and with
//        the core closed (row 8: leftovers ended, run orphaned, card Ready, nothing sent again)
//   K11  a quit that keeps the tasks, then reopen: the same rows as an uninterrupted run
//   F    core crash x "host unknown" (section 7.2, section 3.3 row 5): the host is FROZEN (SIGSTOP on the pid its own state file
//        names; the agent keeps running) while the core is killed. The new core boots, cannot ask the host and must keep the run
//        `running` (never orphaned on a timeout, never failed), start no second agent, settle nothing, post nothing. Asserted only
//        after positive signals: the boot gate is open, the run carries boot's "reconnecting" note, and (macOS) the frozen host's
//        socket holds four unanswered connection attempts of the core's client (each failed, the registry said unknown, it tried
//        again: more than 15 s, longer than any clock of a reattach).
//        Then the host is thawed, the core connects (row 5 becomes row 4), the turn ends: the rows equal an uninterrupted run apart
//        from that one note; one settle, one notification. The host is always thawed (finally, and afterEach).
//
// Not tested here, and why: a notification from the APP core (the Electrobun main process posts it through its native sink, there is
// no way to run one in a test; the same policy code runs in both, covered by notification-policy / headless-notifications tests and
// e2e/one-notification-per-task.spec.ts); the Windows rows (T86, packaged). POSIX only: shell shims, SIGKILL.

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setupKill2 } from "./kill2-test-util.ts";

export type AcpKillKind = "cursor" | "fx" | "antigravity";

export async function defineAcpKillCases(o: { kind: AcpKillKind; prefix: string; port: number }): Promise<void> {
  const WINDOWS_SKIP = process.platform === "win32";
  const k = await setupKill2({ prefix: o.prefix, port: o.port });
  k.afterEachCase();
  afterAll(() => k.afterAllCase());

  const BUN = process.execPath;
  const GATE = path.resolve(import.meta.dir, "kill2-gate-agent-test-util.ts");
  const FIX = path.resolve(import.meta.dir, "..", "fixtures");
  const SCEN = path.join(k.TOOLS, "scenario.json");
  const RECONNECT = /reconnected to the agent host after agetor restart/;

  type Kind = "cursor" | "fx" | "antigravity";
  type Variant = "turn" | "ask";
  type Gate = "none" | "prompt" | "session-new";

  interface Spec {
    kind: Kind;
    /** The variable that points the core at the CLI. */
    binVar: string;
    /** Scenario variables for a variant, and the prompt that goes with it. */
    env(variant: Variant, capture: string): string[];
    prompt(variant: Variant): string;
    mode(variant: Variant): string | undefined;
    /** The cards a variant raises, and how an answer is given (the same one every time). */
    cardKind(variant: Variant): string;
    answer(card: { id: string; kind: string }): Promise<void>;
    /** The methods the stub received, in order (its own capture format). */
    methods(capture: string): string[];
    /** The variable that makes the stub outlive its closed stdin, and how each exit it captured then went (`EOF` or `SIGTERM`). */
    lingerVar: string;
    exitReasons(capture: string): string[];
    /** The `session/*` calls the stub received, in order, with the session id each one named (`new` names none). */
    sessionCalls(capture: string): Array<{ method: string; sessionId: string | null }>;
  }

  const sessionIdIn = (params: unknown): string | null => {
    const id = (params as { sessionId?: unknown } | null | undefined)?.sessionId;
    return typeof id === "string" ? id : null;
  };

  const answerQuestion = async (card: { id: string }, pick: string): Promise<void> => {
    const res = await k.api("POST", `/ask-questions/${card.id}/answer`, { answers: [{ selected: [pick] }] });
    expect(res.status).toBe(200);
  };

  const SPECS: Spec[] = [
    {
      kind: "cursor",
      binVar: "AGETOR_CURSOR_BIN",
      env: (v, cap) => [`CURSOR_FAKE_SCENARIO=${v === "ask" ? "ask" : "tool"}`, `CURSOR_FAKE_CAPTURE=${cap}`],
      prompt: (v) => (v === "ask" ? "ask me which option" : "do the work"),
      mode: () => undefined,
      cardKind: () => "ask_questions",
      answer: (card) => answerQuestion(card, "Alpha"),
      methods: (cap) => k.readJsonl(cap).filter((e) => e.label === "in").map((e) => String(e.msg?.method ?? "")).filter(Boolean),
      lingerVar: "CURSOR_FAKE_EOF_LINGER_MS",
      exitReasons: (cap) => k.readJsonl(cap).filter((e) => e.label === "exit").map((e) => String(e.msg?.reason)),
      sessionCalls: (cap) => k.readJsonl(cap).filter((e) => e.label === "in" && String(e.msg?.method ?? "").startsWith("session/")).map((e) => ({ method: String(e.msg.method), sessionId: sessionIdIn(e.msg.params) })),
    },
    {
      kind: "fx",
      binVar: "AGETOR_FX_BIN",
      env: (v, cap) => [`FX_FAKE_SCENARIO=${v === "ask" ? "permission" : "happy"}`, `FX_FAKE_CAPTURE_FILE=${cap}`],
      prompt: () => "do the work",
      mode: (v) => (v === "ask" ? "auto" : undefined),
      cardKind: () => "fx_permission",
      answer: async (card) => {
        const res = await k.api("POST", `/fx-permissions/${card.id}/answer`, { optionId: "allow-once" });
        expect(res.status).toBe(200);
      },
      methods: (cap) => k.readJsonl(cap).map((e) => String(e.label)).filter((l) => l.startsWith("initialize") || l.startsWith("session/")),
      lingerVar: "FX_FAKE_EOF_LINGER_MS",
      exitReasons: (cap) => k.readJsonl(cap).filter((e) => e.label === "exit").map((e) => String(e.msg?.reason)),
      sessionCalls: (cap) => k.readJsonl(cap).filter((e) => String(e.label).startsWith("session/")).map((e) => ({ method: String(e.label), sessionId: sessionIdIn(e.msg) })),
    },
    {
      kind: "antigravity",
      binVar: "AGETOR_ANTIGRAVITY_BIN",
      env: (_v, cap) => [`AGY_STUB_LOG=${cap}`],
      prompt: (v) => (v === "ask" ? "do the work __stub_elicit__" : "do the work __stub_tool__"),
      mode: () => undefined,
      cardKind: () => "ask_questions",
      answer: (card) => answerQuestion(card, "Blue"),
      methods: (cap) => k.readJsonl(cap).map((e) => String(e.method ?? "")).filter((m) => m === "initialize" || m.startsWith("session/")),
      lingerVar: "AGY_STUB_EOF_LINGER_MS",
      exitReasons: (cap) => k.readJsonl(cap).filter((e) => e.method === "stub:exit").map((e) => String(e.params?.reason)),
      sessionCalls: (cap) => k.readJsonl(cap).filter((e) => String(e.method ?? "").startsWith("session/")).map((e) => ({ method: String(e.method), sessionId: sessionIdIn(e.params) })),
    },
  ];

  /**
   * A CLI shim, a `#!bun` script (one command line for its whole life: a shell shim that `exec`s changes it, and the host then cannot
   * verify a leftover agent, so it would wait 90 s instead of ending it). It reads the scenario file the test writes for each launch,
   * answers the version and help probes, and runs the stub behind the gate for `acp`.
   */
  function writeShims(): void {
    const mk = (name: string, stub: string, version: string, help: string, passThrough = false): string => {
      const file = k.writeTool(name, `#!${BUN}\nimport ${JSON.stringify(GATE)};\n`);
      const config = { bun: BUN, stub, version, help, passThrough, scenario: SCEN };
      writeFileSync(`${file}.json`, JSON.stringify(config));
      return file;
    };
    k.coreExtra.AGETOR_CURSOR_BIN = mk("cursor-agent", path.join(FIX, "cursor/acp-stub.ts"), "2026.05.01", "cursor agent");
    k.coreExtra.AGETOR_CURSOR_ARGS = "";
    k.coreExtra.AGETOR_FX_BIN = mk("fx", path.join(FIX, "fx/acp-stub.ts"), "2026.05.01", "coding agent");
    k.coreExtra.AGETOR_ANTIGRAVITY_BIN = mk("agy", path.join(FIX, "antigravity/agy-acp-stub.ts"), "", "", true);
    k.coreExtra.AGY_STUB_VERSION = "1.5.22";
  }
  if (!WINDOWS_SKIP) writeShims();

  let caseNo = 0;

  /** What a case writes for the next agent launch: where the stub's capture goes, and the gate. */
  interface Armed {
    capture: string;
    release: string;
    /** Let a held answer through (creates the release file). */
    open(): void;
  }

  function arm(spec: Spec, variant: Variant, gate: Gate, extra: Record<string, string> = {}): Armed {
    caseNo++;
    const capture = path.join(k.ROOT, `capture-${caseNo}.jsonl`);
    const release = path.join(k.ROOT, `release-${caseNo}`);
    const env: Record<string, string> = { ...extra };
    for (const l of spec.env(variant, capture)) env[l.slice(0, l.indexOf("="))] = l.slice(l.indexOf("=") + 1);
    if (gate !== "none") {
      env.KILL2_GATE_RELEASE = release;
      env.KILL2_GATE_HOLD_METHODS = gate === "session-new" ? "session/new" : "session/prompt";
    }
    writeFileSync(SCEN, JSON.stringify(env));
    return { capture, release, open: () => writeFileSync(release, "") };
  }

  /** K10: the stub outlives the pipes its dead host leaves behind for this long, so only the core's cleanup can end it in the case's waits. */
  const leftover = (spec: Spec): Record<string, string> => ({ [spec.lingerVar]: "60000" });

  const promptsOf = (spec: Spec, a: Armed): number => spec.methods(a.capture).filter((m) => m === "session/prompt").length;
  const launchesOf = (spec: Spec, a: Armed): number => spec.methods(a.capture).filter((m) => m === "initialize").length;

  async function newTask(spec: Spec, variant: Variant): Promise<string> {
    return await k.createTask(spec.kind, `${spec.kind} ${variant}`, spec.prompt(variant), spec.mode(variant));
  }

  async function waitCard(spec: Spec, id: string): Promise<{ id: string; kind: string }> {
    await k.until(async () => (await k.pendingOf(id)).some((p) => p.kind === spec.cardKind("ask")), 45_000, "the card");
    return (await k.pendingOf(id)).find((p) => p.kind === spec.cardKind("ask"))!;
  }

  /** Waits until the agent has been sent the prompt and the turn has produced something that was saved. */
  async function waitTurnOpen(spec: Spec, a: Armed, id: string): Promise<void> {
    await k.until(() => promptsOf(spec, a) >= 1, 45_000, "the stub to receive the prompt");
    await k.until(() => k.eventsRawOf(id).some((e) => e.stream !== "user" && e.stream !== "status"), 45_000, "the turn's first saved row");
  }

  /** A core, with the kind's harness turned on (an auto-enable is off in these cores; the choice is saved in the data folder). */
  async function boot(spec: Spec) {
    const core = await k.startCore();
    await k.enableHarness(spec.kind);
    return core;
  }

  /** The notifications of the end of the turn. A question or permission card has its own "waiting" post (a new core makes the card again and posts for it again; that is a different notification). */
  const endPosts = async (id: string): Promise<Array<string | undefined>> => (await k.settledPosts(id)).filter((p) => p.kind !== "waiting").map((p) => p.kind);

  const baselines = new Map<string, ReturnType<typeof k.snapshotOf>["view"]>();

  /** The same stub, the same prompt, no kill: what every killed run must equal. */
  async function baselineOf(spec: Spec, variant: Variant) {
    const key = `${spec.kind}/${variant}`;
    const have = baselines.get(key);
    if (have) return have;
    const a = arm(spec, variant, "none");
    const core = await boot(spec);
    const id = await newTask(spec, variant);
    await k.startTask(id);
    if (variant === "ask") await spec.answer(await waitCard(spec, id));
    await k.untilSettled(id);
    expect((await k.runsOf(id)).map((r) => r.status)).toEqual(["succeeded"]);
    expect(promptsOf(spec, a)).toBe(1);
    const view = k.snapshotOf(id).view;
    await k.api("DELETE", `/tasks/${id}`);
    await k.quitCore(core);
    baselines.set(key, view);
    return view;
  }

  /** The views are compared whole; a reconnect adds exactly its breadcrumb and nothing else. */
  function expectLikeUninterrupted(id: string, base: ReturnType<typeof k.snapshotOf>["view"], breadcrumbs: number): void {
    const snap = k.snapshotOf(id, (d) => RECONNECT.test(d));
    expect(snap.dropped.length).toBe(breadcrumbs);
    expect(snap.view).toEqual(base);
  }

  /** The core's own `started` line is written before the launch: a kill that lands before the write loses it (nothing else is lost). */
  const STARTED = /^started — /;
  const withoutStarted = (v: ReturnType<typeof k.snapshotOf>["view"]) => ({ ...v, events: v.events.filter((e) => !(e.stream === "status" && STARTED.test(e.data))) });

  /** Kills the host with SIGKILL after its identity is checked (it is a process this test's core started, named in this test's data folder). */
  function killHost(host: { id: string; hostPid: number }): void {
    const cmd = Bun.spawnSync(["/bin/ps", "-o", "command=", "-p", String(host.hostPid)]).stdout.toString();
    expect(cmd).toContain(`--data-dir ${k.DATA}`);
    expect(cmd).toContain(`--id ${host.id}`);
    process.kill(host.hostPid, "SIGKILL");
  }

  const hostLogHasReply = (hostId: string): boolean => k.hostRecords(hostId).some((r) => r.k === "out" && r.line.includes('"stopReason"'));

  // -- F: a frozen host --------------------------------------------------------------------------------------------------

  const { readHostState } = await import("./registry.ts");
  const { encodeCoreMessage, HOST_PROTOCOL, parseEndpoint } = await import("./protocol.ts");

  /** Pids this file stopped, with the host id each belongs to; each is thawed exactly once. */
  const frozen = new Map<number, string>();
  const psField = (pid: number, field: string): string => Bun.spawnSync(["/bin/ps", "-o", `${field}=`, "-p", String(pid)]).stdout.toString().trim();
  /** Is this pid still the host `hostId` of this data folder (never a reused pid)? */
  const isOurHost = (pid: number, hostId: string): boolean => {
    const cmd = psField(pid, "command");
    return cmd.includes(`--data-dir ${k.DATA}`) && cmd.includes(`--id ${hostId}`);
  };
  /** `T` while a process is stopped. */
  const stateOf = (pid: number): string => psField(pid, "state").slice(0, 1);

  /** SIGSTOP the host: its pid is read back from its own state file and its command line must name this data folder and host id. */
  function freezeHost(host: { id: string; hostPid: number }): void {
    const st = readHostState(k.DATA, host.id);
    expect(st.kind).toBe("ok");
    const pid = st.kind === "ok" ? st.state.host.pid : -1;
    expect(pid).toBe(host.hostPid);
    expect(isOurHost(pid, host.id)).toBe(true);
    frozen.set(pid, host.id);
    process.kill(pid, "SIGSTOP");
  }

  function thawAll(): void {
    for (const [pid, hostId] of [...frozen]) {
      frozen.delete(pid);
      // A stopped process cannot exit, so the pid is still the host; checked anyway before the signal.
      if (isOurHost(pid, hostId)) process.kill(pid, "SIGCONT");
    }
  }

  // The host's socket, seen from the OS (macOS `netstat -an -f unix`). A frozen host accepts nothing, but the kernel completes a
  // connection to its listening socket and keeps it queued with the bytes the client wrote (Recv-Q). A registry probe's hello
  // (`probe: true`, the largest `afterSeq`) is longer than the hello of the core's client, so the two are told apart by that size.
  // After the thaw the host reads every queued hello; an accepted connection whose peer is still open is the core's live one.
  const OS_SOCKETS = process.platform === "darwin";

  function socketOf(hostId: string): { path: string; probeHelloBytes: number } {
    const st = readHostState(k.DATA, hostId);
    if (st.kind !== "ok") throw new Error(`no state file for host ${hostId}`);
    const ep = parseEndpoint(st.state.endpoint);
    if (!ep || ep.kind !== "unix") throw new Error(`host ${hostId} does not listen on a unix socket (${st.state.endpoint})`);
    const probe = encodeCoreMessage({ t: "hello", v: HOST_PROTOCOL, key: st.state.key, afterSeq: Number.MAX_SAFE_INTEGER, probe: true });
    return { path: ep.path, probeHelloBytes: Buffer.byteLength(probe) };
  }

  function connectionsOf(sockPath: string): Array<{ recvQ: number; listening: boolean; peerOpen: boolean }> {
    const ps = Bun.spawnSync(["/usr/sbin/netstat", "-an", "-f", "unix"]);
    if (ps.exitCode !== 0) throw new Error(`netstat failed: ${ps.stderr.toString()}`);
    const base = `/${path.basename(sockPath)}`;
    const out: Array<{ recvQ: number; listening: boolean; peerOpen: boolean }> = [];
    for (const line of ps.stdout.toString().split("\n")) {
      const p = line.trim().split(/\s+/); // Address Type Recv-Q Send-Q Inode Conn Refs Nextref Addr
      if (p.length < 9 || p[1] !== "stream") continue;
      const addr = p.slice(8).join(" ");
      if (addr !== sockPath && !addr.endsWith(base)) continue;
      out.push({ recvQ: Number(p[2]), listening: p[4] !== "0", peerOpen: p[5] !== "0" });
    }
    return out;
  }

  /** Connections of the core's client (not a registry probe) that the frozen host has not taken: one per attempt. */
  const clientAttemptsQueued = (sock: { path: string; probeHelloBytes: number }): number =>
    connectionsOf(sock.path).filter((c) => !c.listening && c.recvQ > 0 && c.recvQ < sock.probeHelloBytes).length;
  /**
   * How many attempts of the core's client the host stays frozen for. Each fails only after the client's hello timeout (5 s), then the
   * client asks the registry and pauses (100 ms growing), so the fourth comes more than 15 s after the first: longer than any clock that
   * applies to a reattach (the replay's 10 s stall, `REPLAY_STALL_MS`; the 15 s a caller waits for a command's acknowledgement). A core
   * that gave the host up on a timer, or whose client stopped on "unknown", is caught while the host is still frozen.
   */
  const CLIENT_ATTEMPTS_WHILE_FROZEN = 4;

  /** The host took every queued hello and holds an open connection: the core's client is connected. */
  const hostHoldsConnection = (sock: { path: string }): boolean => {
    const conns = connectionsOf(sock.path).filter((c) => !c.listening);
    return conns.every((c) => c.recvQ === 0) && conns.some((c) => c.peerOpen);
  };

  /** The note boot writes on a run whose host it cannot ask (registry: unknown); it carries the "reconnecting" marker. */
  const UNKNOWN_NOTE = /\breconnecting\b/i;
  /** The notes of a host found alive (the reconnect breadcrumb) or dead (its log read): neither may appear for a frozen host. */
  const ALIVE_OR_DEAD_NOTE = /reconnected to the agent host|reading what the agent host logged while agetor was away/;
  const statusRows = (id: string, re: RegExp): string[] => k.eventsRawOf(id).filter((e) => e.stream === "status" && re.test(e.data)).map((e) => e.data);

  describe.skipIf(WINDOWS_SKIP)("a core killed with SIGKILL: ACP agents on a real host (K1-K5, K10, K11, core crash x F)", () => {
    for (const spec of SPECS.filter((s) => s.kind === o.kind)) {
      describe(spec.kind, () => {
        // An inner afterEach runs before the file's cleanup (cores, leak check): a case that failed while its host was frozen thaws it first.
        afterEach(() => thawAll());

        test(
          "K1: kill mid-turn: host and agent keep running, the new core reattaches the same run; the rows equal an uninterrupted run; one notification",
          async () => {
            const base = await baselineOf(spec, "turn");
            const a = arm(spec, "turn", "prompt");
            const first = await boot(spec);
            const id = await newTask(spec, "turn");
            await k.startTask(id);
            const host = await k.untilHost(id);
            await waitTurnOpen(spec, a, id);
            const runs = await k.runsOf(id);
            expect(runs.length).toBe(1);

            await k.killCore(first);
            k.expectRunningWithoutCore(host);
            await Bun.sleep(500);
            k.expectRunningWithoutCore(host);
            expect(k.notifierPosts(id)).toEqual([]); // the first core never saw the end

            await k.startCore();
            await k.until(() => k.snapshotOf(id).view.events.some((e) => RECONNECT.test(e.data)), 45_000, "the reattach breadcrumb");
            expect((await k.runsOf(id)).map((r) => [r.id, r.status])).toEqual([[runs[0]!.id, "running"]]);
            k.expectRunningWithoutCore(host);
            a.open();
            await k.untilSettled(id);

            expect((await k.runsOf(id)).map((r) => r.status)).toEqual(["succeeded"]);
            expectLikeUninterrupted(id, base, 1);
            expect(promptsOf(spec, a)).toBe(1);
            expect(launchesOf(spec, a)).toBe(1); // no second agent, no second turn
            expect(await endPosts(id)).toEqual(["succeeded"]);
            await k.removeTask(id, [host]);
          },
          150_000,
        );

        test(
          "K2: the turn ends while no core is there: the new core settles it from the host's log with the real result, once",
          async () => {
            const base = await baselineOf(spec, "turn");
            const a = arm(spec, "turn", "prompt");
            const first = await boot(spec);
            const id = await newTask(spec, "turn");
            await k.startTask(id);
            const host = await k.untilHost(id);
            await waitTurnOpen(spec, a, id);
            const runId = (await k.runsOf(id))[0]!.id;

            await k.killCore(first);
            a.open(); // the turn ends with nobody listening
            await k.waitUntil(() => hostLogHasReply(host.id), 45_000, "the host to log the end of the turn while the core is away");
            expect(k.notifierPosts(id)).toEqual([]);
            expect((k.runRowsOf(id)[0]!).status).toBe("running"); // nothing settled it

            await k.startCore();
            await k.untilSettled(id);
            const done = await k.runsOf(id);
            expect(done.map((r) => [r.id, r.status])).toEqual([[runId, "succeeded"]]); // the real result, not an orphan
            const k2 = k.snapshotOf(id, (d) => RECONNECT.test(d)); // a breadcrumb is there only when the run was still live at boot
            expect(k2.dropped.length).toBeLessThanOrEqual(1);
            expect(k2.view).toEqual(base);
            expect(promptsOf(spec, a)).toBe(1);
            expect(launchesOf(spec, a)).toBe(1);
            expect(await endPosts(id)).toEqual(["succeeded"]);
            await k.removeTask(id, [host]);
          },
          150_000,
        );

        test(
          "K3: an open question or permission request: the new core makes the same card again, the answer reaches the agent once and continues the same turn",
          async () => {
            const base = await baselineOf(spec, "ask");
            const a = arm(spec, "ask", "none");
            const first = await boot(spec);
            const id = await newTask(spec, "ask");
            await k.startTask(id);
            const card = await waitCard(spec, id);
            const host = await k.untilHost(id);
            const runId = (await k.runsOf(id))[0]!.id;

            await k.killCore(first);
            k.expectRunningWithoutCore(host); // the host holds the request open: no timeout

            await k.startCore();
            await k.until(async () => (await k.pendingOf(id)).some((p) => p.kind === spec.cardKind("ask")), 45_000, "the card again");
            const again = (await k.pendingOf(id)).filter((p) => p.kind === spec.cardKind("ask"));
            expect(again.length).toBe(1); // one card, not two
            expect(again[0]!.id).toBe(card.id); // the same card id
            await spec.answer(again[0]!);
            await k.untilSettled(id);

            expect((await k.runsOf(id)).map((r) => [r.id, r.status])).toEqual([[runId, "succeeded"]]); // the SAME run and turn
            expect((await k.pendingOf(id)).length).toBe(0);
            expectLikeUninterrupted(id, base, 1);
            expect(k.hostRecords(host.id).filter((r) => r.k === "sent" && r.outcome !== undefined).length).toBe(1); // answered once
            expect(promptsOf(spec, a)).toBe(1);
            expect(launchesOf(spec, a)).toBe(1);
            expect(await endPosts(id)).toEqual(["succeeded"]);
            await k.removeTask(id, [host]);
          },
          150_000,
        );

        test(
          "K4: kill before the agent gave a session id: the handshake goes on, one run, one launch, one delivery",
          async () => {
            const base = await baselineOf(spec, "turn");
            const a = arm(spec, "turn", "session-new");
            const first = await boot(spec);
            const id = await newTask(spec, "turn");
            await k.startTask(id);
            const host = await k.untilHost(id);
            await k.until(() => spec.methods(a.capture).includes("session/new"), 45_000, "the stub to be asked for a session");
            expect(k.runRowsOf(id)[0]!.status).toBe("running");
            expect(k.snapshotOf(id).view.runs[0]!.hasSession).toBe(false); // no session id yet
            expect(promptsOf(spec, a)).toBe(0);

            await k.killCore(first);
            k.expectRunningWithoutCore(host);
            await k.startCore();
            await k.until(() => k.snapshotOf(id).view.events.some((e) => RECONNECT.test(e.data)), 45_000, "the reattach breadcrumb");
            a.open(); // the agent gives its session id now
            await k.untilSettled(id);

            expect((await k.runsOf(id)).map((r) => r.status)).toEqual(["succeeded"]); // never two runs for one start
            expectLikeUninterrupted(id, base, 1);
            expect(promptsOf(spec, a)).toBe(1);
            expect(spec.methods(a.capture).filter((m) => m === "session/new").length).toBe(1);
            expect(launchesOf(spec, a)).toBe(1);
            expect(await endPosts(id)).toEqual(["succeeded"]);
            await k.removeTask(id, [host]);
          },
          150_000,
        );

        test(
          "K4 (race): kill the moment the host's state file appears: one run, one launch, one delivery",
          async () => {
            const base = await baselineOf(spec, "turn");
            const a = arm(spec, "turn", "none");
            const first = await boot(spec);
            const id = await newTask(spec, "turn");
            const hostsDir = path.join(k.DATA, "hosts");
            const seen = new Promise<void>((resolve) => {
              const timer = setInterval(() => {
                try {
                  if (readdirSync(hostsDir).some((n: string) => n.endsWith(".json"))) {
                    clearInterval(timer);
                    resolve();
                  }
                } catch {
                  /* no hosts folder yet */
                }
              }, 2);
            });
            const starting = k.startTask(id).catch(() => undefined); // the core dies under this request
            await seen;
            await k.killCore(first);
            await starting;

            await k.startCore();
            await k.untilSettled(id, 100_000);
            expect((await k.runsOf(id)).map((r) => r.status)).toEqual(["succeeded"]);
            const snap = k.snapshotOf(id, (d) => RECONNECT.test(d));
            expect(withoutStarted(snap.view)).toEqual(withoutStarted(base)); // however far the handshake got when the kill landed
            expect(promptsOf(spec, a)).toBe(1);
            expect(launchesOf(spec, a)).toBe(1);
            expect(await endPosts(id)).toEqual(["succeeded"]);
            const host = k.hostsOfTask(id)[0];
            if (host) await k.removeTask(id, [host]);
            else await k.api("DELETE", `/tasks/${id}`);
          },
          180_000,
        );

        test(
          "K5: kill between the host's send of the prompt and the core's acknowledgement: delivered once, never sent again",
          async () => {
            const base = await baselineOf(spec, "turn");
            // The agent is held before it gives a session id, so the prompt has not gone out yet; every row the core writes at the launch is saved by then.
            const a = arm(spec, "turn", "session-new");
            const first = await boot(spec);
            const id = await newTask(spec, "turn");
            await k.startTask(id);
            const host = await k.untilHost(id);
            await k.until(() => spec.methods(a.capture).includes("session/new"), 45_000, "the stub to be asked for a session");
            await k.until(() => k.eventsRawOf(id).some((e) => e.stream === "user"), 45_000, "the user's first row to be saved");
            // From here the core's worker cannot commit "delivered": this process holds the database's write lock.
            const release = k.holdWriteLock();
            try {
              a.open();
              await k.waitUntil(() => k.hostRecords(host.id).some((r) => r.k === "sent" && r.method === "session/prompt"), 45_000, "the host to log that it sent the prompt");
              expect(k.messagesOf(id).map((m) => m.state)).toEqual(["sending"]); // sent, not yet acknowledged
              await k.killCore(first);
            } finally {
              release();
            }

            await k.startCore();
            await k.untilSettled(id);
            expect((await k.runsOf(id)).map((r) => r.status)).toEqual(["succeeded"]);
            const messages = k.messagesOf(id);
            expect(messages.map((m) => [m.state, m.attempts])).toEqual([["delivered", 1]]); // sent once; boot did not send it again
            expect(promptsOf(spec, a)).toBe(1);
            expect(launchesOf(spec, a)).toBe(1);
            // The turn is not held (only the session was), so it can end before the new core boots: the host is then dead with its end in the log
            // (row 7) and the breadcrumb says so; alive, it is the reconnect one. Either way the rows are those of an uninterrupted run.
            const snap = k.snapshotOf(id, (d) => RECONNECT.test(d) || /^reading what the agent host logged while agetor was away/.test(d));
            expect(snap.dropped.length).toBe(1);
            expect(withoutStarted(snap.view)).toEqual(withoutStarted(base));
            expect(await endPosts(id)).toEqual(["succeeded"]);
            await k.removeTask(id, [host]);
          },
          150_000,
        );

        test(
          "K11: quit with the tasks kept, then reopen: the same rows as an uninterrupted run",
          async () => {
            const base = await baselineOf(spec, "turn");
            const a = arm(spec, "turn", "prompt");
            const first = await boot(spec);
            const id = await newTask(spec, "turn");
            await k.startTask(id);
            const host = await k.untilHost(id);
            await waitTurnOpen(spec, a, id);
            const runId = (await k.runsOf(id))[0]!.id;

            await k.quitCore(first); // connections close, the agent goes on in its host
            expect(first.proc.exitCode).toBe(0);
            k.expectRunningWithoutCore(host);
            expect(k.runRowsOf(id)[0]!.status).toBe("running");

            await k.startCore();
            await k.until(() => k.snapshotOf(id).view.events.some((e) => RECONNECT.test(e.data)), 45_000, "the reattach breadcrumb");
            a.open();
            await k.untilSettled(id);
            expect((await k.runsOf(id)).map((r) => [r.id, r.status])).toEqual([[runId, "succeeded"]]);
            expectLikeUninterrupted(id, base, 1);
            expect(promptsOf(spec, a)).toBe(1);
            expect(launchesOf(spec, a)).toBe(1);
            expect(await endPosts(id)).toEqual(["succeeded"]);
            await k.removeTask(id, [host]);
          },
          150_000,
        );

        test(
          "Core crash x F (host unknown): the host is frozen while the core is killed: the new core keeps the run running, starts no second agent and settles nothing; once the host answers it connects and the turn ends like an uninterrupted one, one settle, one notification",
          async () => {
            const base = await baselineOf(spec, "turn");
            const a = arm(spec, "turn", "prompt");
            const first = await boot(spec);
            const id = await newTask(spec, "turn");
            await k.startTask(id);
            const host = await k.untilHost(id);
            await waitTurnOpen(spec, a, id);
            await k.until(() => k.messagesOf(id)[0]?.state === "delivered", 30_000, "the prompt to be marked delivered");
            const runId = (await k.runsOf(id))[0]!.id;
            const sock = socketOf(host.id);

            await k.killCore(first);
            try {
              k.expectRunningWithoutCore(host);
              freezeHost(host);
              await k.until(() => stateOf(host.hostPid) === "T", 10_000, "the host to be stopped");

              await k.startCore(); // returns once the boot gate is open: reconcile has handled every running run
              // Positive: boot handled the run as "host unknown" (section 3.3 row 5): it wrote its note, not the alive or dead one.
              await k.until(() => statusRows(id, UNKNOWN_NOTE).length > 0, 30_000, "boot's note for a host it cannot ask").catch((e: Error) => {
                throw new Error(`${e.message} (runs ${JSON.stringify(k.runRowsOf(id).map((r) => r.status))}, status rows ${JSON.stringify(statusRows(id, /./))})`);
              });
              // Positive: the core's client failed attempt after attempt (no `ready` from a frozen host), asked the registry each time, heard
              // "unknown" and tried again.
              if (OS_SOCKETS) {
                await k.until(() => clientAttemptsQueued(sock) >= CLIENT_ATTEMPTS_WHILE_FROZEN, 60_000, `${CLIENT_ATTEMPTS_WHILE_FROZEN} connection attempts of the core's client on the frozen host`).catch((e: Error) => {
                  throw new Error(`${e.message} (queued ${JSON.stringify(connectionsOf(sock.path))}, runs ${JSON.stringify(k.runRowsOf(id).map((r) => r.status))})`);
                });
              }
              expect(stateOf(host.hostPid)).toBe("T"); // still frozen: everything below was decided without the host
              expect(k.pidAlive(host.agentPid)).toBe(true);
              expect(k.runRowsOf(id).map((r) => [r.id, r.status, r.host_id])).toEqual([[runId, "running", host.id]]); // never orphaned, never failed
              expect(await k.columnOf(id)).toBe("running");
              expect(k.messagesOf(id).map((m) => [m.state, m.attempts])).toEqual([["delivered", 1]]);
              expect(promptsOf(spec, a)).toBe(1);
              expect(launchesOf(spec, a)).toBe(1); // no second agent
              expect(statusRows(id, /^exit:/)).toEqual([]); // nothing settled
              expect(k.notifierPosts(id)).toEqual([]); // nothing announced
              expect(statusRows(id, UNKNOWN_NOTE)).toHaveLength(1);
              expect(statusRows(id, ALIVE_OR_DEAD_NOTE)).toEqual([]);
            } finally {
              thawAll();
            }

            // The host answers again: the new core connects to it (row 5 becomes row 4), and only then does the turn go on.
            if (OS_SOCKETS) await k.until(() => hostHoldsConnection(sock), 45_000, "the thawed host to hold the core's connection");
            expect(k.runRowsOf(id)[0]!.status).toBe("running");
            a.open();
            await k.untilSettled(id);
            expect((await k.runsOf(id)).map((r) => [r.id, r.status])).toEqual([[runId, "succeeded"]]);
            const snap = k.snapshotOf(id, (d) => UNKNOWN_NOTE.test(d) || ALIVE_OR_DEAD_NOTE.test(d));
            expect(snap.dropped).toHaveLength(1); // boot's one note, and nothing else differs from an uninterrupted run
            expect(snap.dropped[0]).toMatch(UNKNOWN_NOTE);
            expect(snap.view).toEqual(base);
            expect(statusRows(id, /^exit:/)).toHaveLength(1); // one settle
            expect(promptsOf(spec, a)).toBe(1);
            expect(launchesOf(spec, a)).toBe(1);
            expect(await endPosts(id)).toEqual(["succeeded"]); // one notification
            await k.removeTask(id, [host]);
          },
          150_000,
        );

        test(
          "K10 (core alive): the host is killed: leftovers ended, the run fails, the card goes to Blocked, the next message resumes",
          async () => {
            const a = arm(spec, "turn", "prompt", leftover(spec));
            await boot(spec);
            const id = await newTask(spec, "turn");
            await k.startTask(id);
            const host = await k.untilHost(id);
            await waitTurnOpen(spec, a, id);
            const sessionCol = `${spec.kind}_session_id` as const;
            await k.until(() => (k.runRowsOf(id)[0]![sessionCol] ?? "") !== "", 30_000, "the conversation id on the run row");
            const session = k.runRowsOf(id)[0]![sessionCol]!;

            killHost(host);
            await k.until(() => (k.runRowsOf(id)[0]!.status !== "running"), 90_000, "the run to settle after its host died");
            expect(k.runRowsOf(id)[0]!.status).toBe("failed");
            await k.until(() => !k.pidAlive(host.agentPid), 30_000, "the leftover agent to be ended");
            // The stub lingers 60 s past its end of stdin: it left because the core ended it, not by itself.
            await k.until(() => spec.exitReasons(a.capture).length > 0, 10_000, "the old agent's exit line");
            expect(spec.exitReasons(a.capture)).toEqual(["SIGTERM"]);
            expect(await k.columnOf(id)).toBe("blocked");
            // A host that died is the run's failure and the card's "session ended" block: two events, one notification id (the second replaces the first on screen).
            expect((await endPosts(id)).sort()).toEqual(["failed", "session-ended"]);

            // the next message resumes the conversation on a new host (its agent is not held now)
            a.open();
            const runs = await k.runsOf(id);
            const sent = await k.api<{ delivered?: boolean }>("POST", `/runs/${runs[0]!.id}/input`, { line: "go on" });
            expect(sent.status).toBe(200);
            await k.until(async () => (await k.runsOf(id)).length === 2, 60_000, "the second run");
            await k.untilSettled(id);
            expect((await k.runsOf(id)).map((r) => r.status).sort()).toEqual(["failed", "succeeded"]);
            // "Resumes the conversation" is the SAME session id, not a fresh conversation: the second run holds the id of the first, and the
            // agent was asked to load or resume exactly that id (one `session/new` in all, for the first launch only).
            const rows = k.runRowsOf(id);
            expect(rows).toHaveLength(2);
            expect(rows[1]![sessionCol]).toBe(session);
            const calls = spec.sessionCalls(a.capture);
            expect(calls.filter((c) => c.method === "session/new"), `the session calls: ${JSON.stringify(calls)}`).toHaveLength(1);
            const resumed = calls.filter((c) => c.method === "session/load" || c.method === "session/resume");
            expect(resumed.length, `the session calls: ${JSON.stringify(calls)}`).toBeGreaterThan(0);
            expect(resumed.every((c) => c.sessionId === session)).toBe(true);
            const live = k.hostsOfTask(id);
            await k.removeTask(id, live.map((h) => ({ hostPid: h.hostPid, agentPid: h.agentPid })));
          },
          180_000,
        );

        test(
          "K10 (core closed): the core is killed, then the host: boot orphans the run (row 8), ends the leftover agent, the card goes to Ready, nothing is sent again",
          async () => {
            const a = arm(spec, "turn", "prompt", leftover(spec));
            const first = await boot(spec);
            const id = await newTask(spec, "turn");
            await k.startTask(id);
            const host = await k.untilHost(id);
            await waitTurnOpen(spec, a, id);

            await k.killCore(first);
            killHost(host);
            await k.waitUntil(() => !k.pidAlive(host.hostPid), 15_000, "the host to be gone");
            const promptsBefore = promptsOf(spec, a);
            expect(k.pidAlive(host.agentPid), "the agent outlives its host: nothing but the next boot may end it now").toBe(true);

            await k.startCore();
            await k.until(() => k.runRowsOf(id)[0]!.status !== "running", 90_000, "boot to settle the run");
            expect(k.runRowsOf(id)[0]!.status).toBe("orphaned");
            expect(await k.columnOf(id)).toBe("ready");
            await k.until(() => !k.pidAlive(host.agentPid), 30_000, "the leftover agent to be ended");
            await k.until(() => spec.exitReasons(a.capture).length > 0, 10_000, "the old agent's exit line");
            expect(spec.exitReasons(a.capture)).toEqual(["SIGTERM"]);
            expect(promptsOf(spec, a)).toBe(promptsBefore); // nothing was sent again
            expect(launchesOf(spec, a)).toBe(1);
            expect((await k.runsOf(id)).length).toBe(1);
            await k.api("DELETE", `/tasks/${id}`);
          },
          150_000,
        );
      });
    }
  });
}
