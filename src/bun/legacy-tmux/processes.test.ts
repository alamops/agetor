// T54, plan §7.5: finding the agent of an old tmux run and ending it, and the tmux server rule.
// Fake process table for every row; a PRIVATE tmux socket (and only sessions this file starts) for the real checks.

const WINDOWS = process.platform === "win32";

import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { systemProcessTable } from "../host/process-tree.ts";
import {
  cmdHasSessionId,
  cmdNamesPath,
  deriveLegacySocketName,
  endIdleLegacyServers,
  endLegacyProcess,
  findClaudeSessions,
  findRunProcesses,
  noteFollowerFailure,
  legacySocketIdentity,
  matchAgentProcesses,
  ownsSocket,
  parseTmuxCommand,
  serverHoldsOnlyControl,
  systemProcessDeps,
  tokenizeCommand,
  __resetNotedLeftAloneForTest,
} from "./processes.ts";
import { FakeProcs, OUR_SOCKET, T0 } from "./test-table.ts";
import { snapshotTestEnv } from "../test-data-dir.ts";

// Pinned before anything that reads them is loaded.
const HOME_DIR = mkdtempSync(path.join(tmpdir(), "agt-t54-home-"));
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["HOME", "AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]);
process.env.HOME = HOME_DIR;
process.env.AGETOR_DATA_DIR = path.join(HOME_DIR, "data");
process.env.CLAUDE_CONFIG_DIR = path.join(HOME_DIR, "claude");
process.env.CODEX_HOME = path.join(HOME_DIR, "codex");
const { rmTestRoot } = await import("../test-data-dir.ts");
afterAll(() => {
  rmTestRoot(HOME_DIR, process.env.AGETOR_DATA_DIR!);
  restoreEnv();
});

const SID = "5b0e2a52-6f6a-4a64-9d8a-0c4d4a8f1c11";

describe("our socket", () => {
  test("derive and pick the same name the old build did (the names below were recorded from its deriveTmuxSocketName)", () => {
    const recorded: Array<[string, string]> = [
      ["/h/.agetor", "agetor"],
      ["/h/.agetor-dev", "agetor-dev"],
      ["/h/ünï code/.x y", "x-y"],
      ["/h/-weird", "weird"],
      ["/h/.-y", "y"],
      ["/", "agetor"],
      ["/h/...", "agetor"],
    ];
    for (const [d, name] of recorded) expect(deriveLegacySocketName(d)).toBe(name);
    expect(legacySocketIdentity("/h/.agetor-dev", {}).name).toBe("agetor-dev");
    // the retired AGETOR_TMUX_SOCKET override is not read, whatever it holds
    expect(legacySocketIdentity("/h/.agetor", { AGETOR_TMUX_SOCKET: "custom" }).name).toBe("agetor");
    expect(legacySocketIdentity("/h/.agetor", { AGETOR_TMUX_SOCKET: "default" })).toEqual({ name: "agetor", path: null });
    expect(legacySocketIdentity("/h/.agetor", { AGETOR_TMUX_SOCKET: "custom", NODE_ENV: "test" }).name).toBe("agetor-test-agetor");
    // under `bun test` (NODE_ENV=test) the socket is private to the data folder: never the shared `agetor-test` an old test run
    // left on a developer's machine, and never another test's folder (a core a test boots sweeps only its own)
    expect(legacySocketIdentity("/h/.agetor", { NODE_ENV: "test" }).name).toBe("agetor-test-agetor");
    expect(legacySocketIdentity("/tmp/agt-run-1/data", { NODE_ENV: "test" }).name).toBe("agetor-test-data");
    expect(legacySocketIdentity("/tmp/agt-run-1/data", { NODE_ENV: "test" }).name).not.toBe("agetor-test");
    expect(legacySocketIdentity("/h/.agetor").name).toBe("agetor-test-agetor");
  });

  test("a command line names our socket by -L, by -S, or as a server's title; the default socket is never ours", () => {
    const mine = { name: "agetor-test", path: "/s/agetor-test" };
    const own = (cmd: string): boolean => { const p = parseTmuxCommand(cmd); return p !== null && ownsSocket(p, mine); };
    expect(own("tmux -L agetor-test new-session -d -s a")).toBe(true);
    expect(own("/opt/homebrew/bin/tmux -Lagetor-test new-session")).toBe(true);
    expect(own("tmux -S /s/agetor-test new-session")).toBe(true);
    expect(own("tmux: server (/tmp/tmux-501/agetor-test)")).toBe(true);
    expect(own("C:\\psmux\\tmux.exe -L agetor-test new-session -d")).toBe(true);
    expect(own("tmux -L agetor new-session -d -s a")).toBe(false); // someone else's socket
    expect(own("tmux -L agetor-testing new-session")).toBe(false); // a longer name is not ours
    expect(own("tmux -S /s/other new-session")).toBe(false);
    expect(own("tmux: server (/tmp/tmux-501/default)")).toBe(false);
    expect(own("tmux new-session -d -s a")).toBe(false); // no socket named: the default one
    expect(parseTmuxCommand("sh -c tmux -L agetor-test x")).toBeNull(); // not a tmux program
    expect(parseTmuxCommand("tmux -L agetor-test -CC new-session -A -s _agetor-ctl")?.control).toBe(true);
    const none = { name: null, path: null };
    expect(ownsSocket(parseTmuxCommand("tmux -L agetor-test new-session")!, none)).toBe(false);
  });

  test("tokens respect quotes, and a session id or a path is found only as a whole word", () => {
    expect(tokenizeCommand(`claude --session-id ${SID} -p 'a b' "c d"`)).toEqual(["claude", "--session-id", SID, "-p", "a b", "c d"]);
    expect(cmdHasSessionId(`claude --session-id ${SID}`, SID)).toBe(true);
    expect(cmdHasSessionId(`claude --resume=${SID}`, SID)).toBe(true);
    expect(cmdHasSessionId(`claude -p ${SID}`, SID)).toBe(false); // not the value of a session flag
    expect(cmdHasSessionId(`claude --session-id ${SID}x`, SID)).toBe(false);
    expect(cmdHasSessionId(`claude --session-id ${SID} -- fix it`, SID)).toBe(true); // the id comes before the prompt
    expect(cmdNamesPath("bun run-capture.js --stdout /d/a.jsonl -- codex", "/d/a.jsonl")).toBe(true);
    expect(cmdNamesPath("cat /d/a.jsonl.bak", "/d/a.jsonl")).toBe(false);
    expect(cmdNamesPath("cat /x/d/a.jsonl", "/d/a.jsonl")).toBe(false);
  });
});

describe("matching the agent of a run (§7.5: below our server, plus a session id or the log path)", () => {
  test("a claude below our server with the session id matches; the topmost of a chain is the match", () => {
    const f = new FakeProcs();
    f.add(100, 1, "tmux -L agetor-test new-session -d -s agetor-old1 sh -c claude");
    f.add(200, 100, `zsh -c claude --session-id ${SID}`);
    f.add(201, 200, `claude --session-id ${SID}`);
    const m = matchAgentProcesses(f.procs, OUR_SOCKET, { sessionId: SID, logPaths: [] }, "darwin");
    expect(m.map((x) => x.proc.pid)).toEqual([200]);
    expect(m[0]!.how).toBe("session-id");
    expect(m[0]!.server?.pid).toBe(100);
  });

  test("the same command line below ANOTHER socket, or below no tmux at all, is not ours", () => {
    const other = new FakeProcs();
    other.add(100, 1, "tmux -L agetor new-session -d -s agetor-old1 sh -c claude");
    other.add(200, 100, `claude --session-id ${SID}`);
    expect(matchAgentProcesses(other.procs, OUR_SOCKET, { sessionId: SID, logPaths: [] }, "darwin")).toEqual([]);
    const loose = new FakeProcs();
    loose.add(200, 1, `claude --session-id ${SID}`);
    expect(matchAgentProcesses(loose.procs, OUR_SOCKET, { sessionId: SID, logPaths: [] }, "darwin")).toEqual([]);
    const control = new FakeProcs();
    control.add(100, 1, "tmux -N -L agetor-test -C new-session -A -s _agetor-ctl sleep 0.5");
    control.add(200, 100, `claude --session-id ${SID}`);
    expect(matchAgentProcesses(control.procs, OUR_SOCKET, { sessionId: SID, logPaths: [] }, "darwin")).toEqual([]);
  });

  test("a codex has neither in its arguments: it is matched by the log it holds open, and only then", () => {
    const f = new FakeProcs();
    f.add(100, 1, "tmux -L agetor-test new-session -d -s agetor-old1 sh -c exec codex");
    f.add(200, 100, "codex exec --json --color never -");
    f.add(300, 100, "codex exec --json --color never -"); // another run's codex
    const log = "/d/codex-logs/r1.jsonl";
    expect(matchAgentProcesses(f.procs, OUR_SOCKET, { logPaths: [log] }, "darwin")).toEqual([]);
    const m = matchAgentProcesses(f.procs, OUR_SOCKET, { logPaths: [log], openers: new Set([200]) }, "darwin");
    expect(m.map((x) => [x.proc.pid, x.how])).toEqual([[200, "open-log"]]);
  });

  test("a process that is not a descendant of the server cannot match through the open file either", () => {
    const f = new FakeProcs();
    f.add(100, 1, "tmux -L agetor-test new-session -d -s a sh -c x");
    f.add(900, 1, "tail -f /d/codex-logs/r1.jsonl");
    expect(matchAgentProcesses(f.procs, OUR_SOCKET, { logPaths: ["/d/codex-logs/r1.jsonl"], openers: new Set([900]) }, "darwin")).toEqual([]);
  });

  test("Windows, no server above: only what the old build alone wrote (run-capture naming the log, claude --session-id); a --resume of the same id is a person's or the new host's, and is left alone", () => {
    const f = new FakeProcs();
    f.add(10, 1, "bun C:\\app\\run-capture.js --stdout C:\\d\\codex-logs\\r1.jsonl --exit-code C:\\d\\x -- codex exec -");
    f.add(11, 1, "tail C:\\d\\codex-logs\\r1.jsonl"); // names the log but is not the capture helper
    f.add(12, 1, `claude --session-id ${SID}`);
    f.add(13, 1, "codex exec -");
    f.add(14, 1, `claude --resume ${SID}`); // the user's terminal, or the new SDK host's own claude
    f.add(15, 1, `claude -r ${SID}`);
    f.add(16, 1, `claude -s ${SID}`);
    f.add(17, 1, `claude --session ${SID}`);
    const query = { sessionId: SID, logPaths: ["C:\\d\\codex-logs\\r1.jsonl"], openers: new Set([13]) };
    const m = matchAgentProcesses(f.procs, OUR_SOCKET, query, "win32");
    expect(m.map((x) => x.proc.pid).sort()).toEqual([10, 12]);
  });

  test("Windows, a psmux server of ours above it: any session flag counts, as on POSIX", () => {
    const f = new FakeProcs();
    f.add(100, 1, "C:\\psmux\\tmux.exe -L agetor-test new-session -d -s agetor-old1 claude");
    f.add(14, 100, `claude --resume ${SID}`);
    f.add(15, 1, `claude --resume ${SID}`); // not below it
    expect(matchAgentProcesses(f.procs, OUR_SOCKET, { sessionId: SID, logPaths: [] }, "win32").map((x) => x.proc.pid)).toEqual([14]);
  });

  test("S18: a prompt argument that mentions another session's `--resume <id>` is not a flag of that claude", () => {
    const OTHER = "22222222-2222-4222-8222-222222222222";
    const f = new FakeProcs();
    f.add(100, 1, "tmux -L agetor-test new-session -d -s agetor-old1 sh -c claude");
    // The old build put the prompt after `--`; `ps` shows it as plain words, quotes gone.
    f.add(201, 100, `claude --session-id ${OTHER} --model opus -- please run claude --resume ${SID} and then --session-id ${SID} again`);
    expect(cmdHasSessionId(f.procs[1]!.cmd, SID)).toBe(false);
    expect(matchAgentProcesses(f.procs, OUR_SOCKET, { sessionId: SID, logPaths: [] }, "darwin")).toEqual([]);
    expect(matchAgentProcesses(f.procs, OUR_SOCKET, { sessionId: OTHER, logPaths: [] }, "darwin").map((x) => x.proc.pid)).toEqual([201]);
    expect(findClaudeSessions(f.procs, OUR_SOCKET).map((x) => x.sessionId)).toEqual([OTHER]);
  });

  test("the idle sweep's list needs a server of ours above the claude on every platform (Windows too)", () => {
    const f = new FakeProcs();
    f.add(100, 1, "C:\\psmux\\tmux.exe -L agetor-test new-session -d -s agetor-old1 claude");
    f.add(14, 100, `claude --session-id ${SID}`);
    f.add(15, 1, `claude --session-id 22222222-2222-4222-8222-222222222222`); // a person's terminal
    f.add(16, 1, `claude --resume 33333333-3333-4333-8333-333333333333`);
    expect(findClaudeSessions(f.procs, OUR_SOCKET).map((x) => x.proc.pid)).toEqual([14]);
  });

});

describe("findRunProcesses", () => {
  test("asks for the open file only when the command lines found nothing and a server of ours has processes below it", async () => {
    const f = new FakeProcs();
    f.add(100, 1, "tmux -L agetor-test new-session -d -s a sh -c x");
    f.add(200, 100, "codex exec -");
    let asked = 0;
    const deps = f.deps([200], { openFiles: async () => { asked += 1; return new Set([200]); } });
    expect((await findRunProcesses(deps, { logPaths: ["/d/c.jsonl"] })).matches.map((m) => m.proc.pid)).toEqual([200]);
    expect(asked).toBe(1);
    f.add(300, 100, "claude --session-id " + SID);
    asked = 0;
    await findRunProcesses(deps, { sessionId: SID, logPaths: ["/d/c.jsonl"] });
    expect(asked).toBe(0);
  });

  test("a failed file lookup is not 'gone': the answer says it is not certain", async () => {
    const f = new FakeProcs();
    f.add(100, 1, "tmux -L agetor-test new-session -d -s a sh -c x");
    f.add(200, 100, "codex exec -");
    const out = await findRunProcesses(f.deps("lookup-failed"), { logPaths: ["/d/c.jsonl"] });
    expect(out).toEqual({ matches: [], certain: false });
    f.listFails = true;
    expect((await findRunProcesses(f.deps(), { logPaths: [] })).certain).toBe(false);
  });
});

describe("noteFollowerFailure", () => {
  test("says what failed and the error's name, never a pid 0, a message or a command line", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      noteFollowerFailure("following an old run", new TypeError("path /secret/token=hunter2 missing"));
      const logged = warn.mock.calls.map((c: unknown[]) => c.join(" ")).join("\n");
      expect(logged).toBe("[agetor] legacy tmux: following an old run failed (TypeError)");
    } finally { warn.mockRestore(); }
  });
});

describe("ending a process (§7.5: a process failing a check is left alone, noted without its command line)", () => {
  let warn: ReturnType<typeof spyOn>;
  beforeEach(() => {
    __resetNotedLeftAloneForTest();
    warn = spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => { warn.mockRestore(); });

  test("a verified process and its children are signalled, leaves first", async () => {
    const f = new FakeProcs();
    f.add(100, 1, "tmux -L agetor-test new-session -d -s a sh -c x");
    const agent = f.add(200, 100, "claude --session-id " + SID);
    f.add(201, 200, "/bin/zsh -c source /c/shell-snapshots/snapshot-zsh-1.sh && eval sleep");
    expect(await endLegacyProcess(agent, f.deps())).toBe("ended");
    expect(f.signals.map((s) => s.pid)).toEqual([201, 200]);
    expect(f.signalled(100)).toBe(false); // the tmux server is not this call's to end
  });

  test("a pid reused by another process (another start time) is never signalled", async () => {
    const f = new FakeProcs();
    const agent = { pid: 200, ppid: 100, start: T0, cmd: "claude --session-id " + SID };
    f.add(200, 1, "something-else", "2026-12-08T10:00:00Z");
    expect(await endLegacyProcess(agent, f.deps())).toBe("gone");
    expect(f.signals).toEqual([]);
  });

  test("a process left alone is noted once, however often it is asked again (N30)", async () => {
    const f = new FakeProcs();
    const agent = { pid: 4321, ppid: 100, start: T0, cmd: "claude --session-id " + SID };
    f.add(4321, 100, "claude --session-id something-else");
    for (let i = 0; i < 3; i++) expect(await endLegacyProcess(agent, f.deps())).toBe("left-alone");
    expect(warn.mock.calls.filter((c: unknown[]) => c.join(" ").includes("pid 4321"))).toHaveLength(1);
  });

  test("a changed command line is left alone and noted by pid only, never with the command line", async () => {
    const f = new FakeProcs();
    const agent = { pid: 200, ppid: 100, start: T0, cmd: "claude --session-id " + SID };
    f.add(200, 100, "claude --session-id SECRET-DIFFERENT --token hunter2");
    expect(await endLegacyProcess(agent, f.deps())).toBe("left-alone");
    expect(f.signals).toEqual([]);
    const logged = warn.mock.calls.map((c: unknown[]) => c.join(" ")).join("\n");
    expect(logged).toContain("pid 200");
    expect(logged).not.toContain("hunter2");
    expect(logged).not.toContain(SID);
    expect(logged).not.toContain("claude");
  });

  test("a process table that cannot be read leaves everything alone", async () => {
    const f = new FakeProcs();
    const agent = f.add(200, 100, "claude");
    f.listFails = true;
    expect(await endLegacyProcess(agent, f.deps())).toBe("left-alone");
    expect(f.signals).toEqual([]);
  });

  test("pid 1 and the core's own pid are never signalled", async () => {
    const f = new FakeProcs();
    const init = f.add(1, 0, "launchd");
    expect(await endLegacyProcess(init, f.deps())).toBe("left-alone");
    expect(f.signals).toEqual([]);
  });
});

describe("the tmux server (§7.5: ended only when it owns our socket and only _agetor-ctl is left)", () => {
  test("only the control session left: the server is ended, and nothing else", async () => {
    const f = new FakeProcs();
    f.add(100, 1, "tmux -L agetor-test new-session -d -s agetor-old1 sh -c exec codex");
    f.add(101, 100, "sleep 0.5");
    f.add(900, 1, "some-other-program");
    expect(await endIdleLegacyServers(f.deps())).toEqual({ ended: 1, kept: 0 });
    expect(f.signals.map((s) => s.pid)).toEqual([101, 100]);
  });

  test("a live agent below it: the server is kept and nothing is signalled", async () => {
    const f = new FakeProcs();
    f.add(100, 1, "tmux -L agetor-test new-session -d -s agetor-old1 sh -c exec codex");
    f.add(101, 100, "sleep 0.5");
    f.add(200, 100, "codex exec --json -");
    expect(await endIdleLegacyServers(f.deps())).toEqual({ ended: 0, kept: 1 });
    expect(f.signals).toEqual([]);
  });

  test("a server of another socket, a control client, and an attached client are never ended", async () => {
    const f = new FakeProcs();
    f.add(100, 1, "tmux -L agetor new-session -d -s a sh"); // the production socket of this machine
    f.add(110, 1, "tmux new-session -d -s b sh"); // the default socket
    f.add(120, 500, "tmux -N -L agetor-test -C new-session -A -s _agetor-ctl sleep 0.5"); // our control client
    f.add(130, 500, "tmux -L agetor-test attach-session -t x"); // a person's client
    f.add(140, 1, "tmux -L agetor-test -CC new-session -A -s y"); // control-mode, daemon-shaped
    expect(await endIdleLegacyServers(f.deps())).toEqual({ ended: 0, kept: 0 });
    expect(f.signals).toEqual([]);
  });

  test("an orphaned tmux command of ours with no start verb, or a client verb, is a client and is never ended or counted", async () => {
    const f = new FakeProcs();
    const bare = f.add(100, 1, "tmux -L agetor-test"); // a bare client: no verb, its terminal's shell is gone
    f.add(110, 1, "tmux -L agetor-test has-session -t agetor-x");
    f.add(120, 1, "tmux -N -L agetor-test list-sessions");
    f.add(130, 1, "psmux -L agetor-test");
    expect(await endIdleLegacyServers(f.deps())).toEqual({ ended: 0, kept: 0 });
    expect(f.signals).toEqual([]);
    expect(serverHoldsOnlyControl(bare, f.procs, OUR_SOCKET)).toBe(false);
  });

  test("the verbs the old build started its server with (and the server's own title) are servers", async () => {
    for (const cmd of [
      "tmux -L agetor-test new-session -d -s a sh",
      "tmux -L agetor-test new -d -s a sh",
      "tmux -L agetor-test start-server",
      "tmux -2 -u -L agetor-test start",
    ]) {
      const f = new FakeProcs();
      f.add(100, 1, cmd);
      expect(await endIdleLegacyServers(f.deps()), cmd).toEqual({ ended: 1, kept: 0 });
    }
  });

  test("a tmux command of ours that is still running under a live parent is a client, not a server, and is not counted", async () => {
    const f = new FakeProcs();
    f.add(500, 1, "zsh");
    f.add(501, 500, "tmux -L agetor-test has-session -t agetor-x");
    f.add(100, 1, "tmux -L agetor-test new-session -d -s a sh");
    expect(await endIdleLegacyServers(f.deps())).toEqual({ ended: 1, kept: 0 });
    expect(f.signalled(501)).toBe(false);
  });

  test("Windows: servers are counted and left alone (no single snapshot to check and signal from)", async () => {
    const f = new FakeProcs();
    f.add(100, 1, "C:\\psmux\\tmux.exe -L agetor-test new-session -d -s a sh");
    f.add(101, 100, "sleep 0.5");
    expect(await endIdleLegacyServers(f.deps([], { platform: "win32" }))).toEqual({ ended: 0, kept: 1 });
    expect(f.signals).toEqual([]);
    expect(await endIdleLegacyServers(f.deps())).toEqual({ ended: 1, kept: 0 }); // the same table on POSIX
  });

  test("the default socket is never ended, even when the identity is the default", async () => {
    const f = new FakeProcs();
    f.add(110, 1, "tmux new-session -d -s b sh");
    f.add(111, 110, "sleep 0.5");
    const deps = f.deps([], { identity: { name: null, path: null } });
    expect(await endIdleLegacyServers(deps)).toEqual({ ended: 0, kept: 0 });
    expect(f.signals).toEqual([]);
  });

  test("a session that appears between the check and the signal stops it (the check and the signal use one snapshot)", async () => {
    const f = new FakeProcs();
    f.add(100, 1, "tmux -L agetor-test new-session -d -s a sh");
    f.add(101, 100, "sleep 0.5");
    f.beforeListSync = () => { f.add(200, 100, "codex exec --json -"); };
    const out = await endIdleLegacyServers(f.deps());
    expect(out).toEqual({ ended: 0, kept: 1 });
    expect(f.signals).toEqual([]);
  });

  test("the control pane in the moment before its shell has exec'd sleep still counts as the control session", async () => {
    const f = new FakeProcs();
    f.add(100, 1, "tmux -L agetor-test new-session -d -s a sh");
    f.add(101, 100, "/bin/zsh -c sleep 0.5");
    expect(await endIdleLegacyServers(f.deps())).toEqual({ ended: 1, kept: 0 });
    const g = new FakeProcs();
    g.add(100, 1, "tmux -L agetor-test new-session -d -s a sh");
    g.add(101, 100, "/bin/zsh -c sleep 300"); // a different pane
    expect(await endIdleLegacyServers(g.deps())).toEqual({ ended: 0, kept: 1 });
  });

  test("a server whose parent is still alive is a client in disguise, not the daemon", () => {
    const f = new FakeProcs();
    const server = f.add(100, 500, "tmux -L agetor-test new-session -d -s a sh");
    f.add(500, 1, "zsh");
    expect(serverHoldsOnlyControl(server, f.procs, OUR_SOCKET)).toBe(false);
  });
});

// -- a real tmux, on a PRIVATE socket ----------------------------------------------------------------------------
//
// tmux is started only here, in a test, on a socket named for this file and a TMUX_TMPDIR of its own: the machine's
// own tmux servers (the production `agetor` socket, any other) are never named, never listed, never signalled.

const REAL_TMUX = Bun.which("tmux");
const realSkip = WINDOWS || !REAL_TMUX;
// Plan §5: a missing dependency fails in CI, it never skips silently (the convention of scripts/build-keyhelper.test.ts).
// ci.yml installs tmux on the one shard that runs this file; `CI=true` and no tmux is a broken runner, not a skip.
const MISSING_TMUX_IN_CI = !WINDOWS && !REAL_TMUX && process.env.CI === "true";
const SOCKET = `agt-t54-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
const TMUX_TMP = mkdtempSync(path.join(tmpdir(), "agt-t54-tmux-"));
const mySocket = { name: SOCKET, path: null };

function tmux(...args: string[]): { code: number; out: string } {
  const r = Bun.spawnSync([REAL_TMUX!, "-f", "/dev/null", "-L", SOCKET, ...args], {
    env: { ...process.env, TMUX_TMPDIR: TMUX_TMP, TMUX: "" },
    stdin: "ignore",
  });
  return { code: r.exitCode ?? -1, out: r.stdout.toString() };
}

afterAll(() => {
  if (REAL_TMUX && !WINDOWS) tmux("kill-server"); // our own private socket only
  rmSync(TMUX_TMP, { recursive: true, force: true });
});

async function waitFor(what: () => boolean | Promise<boolean>, ms = 8000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await what()) return true;
    await Bun.sleep(40);
  }
  return false;
}

describe(`real tmux on a private socket${realSkip ? " (SKIPPED: " + (WINDOWS ? "tmux server processes differ on Windows; psmux is covered by the fake table" : "tmux is not installed") + ")" : ""}`, () => {
  const deps = () => ({ ...systemProcessDeps("/unused"), identity: mySocket, termWaitMs: 3000 });

  if (MISSING_TMUX_IN_CI) {
    test("tmux is required under CI", () => {
      throw new Error("tmux not found on PATH but CI=true: .github/workflows/ci.yml installs it on the shard that runs this file");
    });
  }

  test.skipIf(realSkip)("the agent below the server is found by its session id and ended; then the tmux server goes, once only the control session is left", async () => {
    // an "agent" whose command line carries a session id, below a real server
    const agent = path.join(TMUX_TMP, "agent.sh");
    await Bun.write(agent, "#!/bin/sh\nsleep 300\n");
    const { chmodSync } = await import("node:fs");
    chmodSync(agent, 0o755);
    // the control session the old build kept: a pane that exits at once and stays dead
    expect(tmux("start-server", ";", "set-option", "-g", "exit-empty", "off", ";", "set-option", "-g", "remain-on-exit", "on", ";", "new-session", "-d", "-s", "_agetor-ctl", "sleep 0.5").code).toBe(0);
    expect(tmux("new-session", "-d", "-s", "agetor-t1", `${agent} --session-id ${SID}`).code).toBe(0);

    const found = await (async () => {
      let r = await findRunProcesses(deps(), { sessionId: SID, logPaths: [] });
      await waitFor(async () => { r = await findRunProcesses(deps(), { sessionId: SID, logPaths: [] }); return r.matches.length > 0; });
      return r;
    })();
    expect(found.matches.length).toBeGreaterThan(0);
    const serverPid = found.matches[0]!.server!.pid;

    // while the agent lives, the server is kept
    expect(await endIdleLegacyServers(deps())).toMatchObject({ ended: 0, kept: 1 });
    expect(tmux("has-session", "-t", "agetor-t1").code).toBe(0);

    for (const m of found.matches) expect(await endLegacyProcess(m.proc, deps())).toBe("ended");
    // the pane died; the server (with remain-on-exit it keeps the dead panes) holds only the control session now
    await waitFor(async () => (await findRunProcesses(deps(), { sessionId: SID, logPaths: [] })).matches.length === 0);
    // wait for the process table to show exactly what the end check looks for, with nothing left to change under it: the server
    // holds only the control session, and no child of it is still alive or unreaped. The control pane's own `sleep 0.5` can outlive
    // all of the above on a fast machine, and one that exits during the check leaves a zombie the check rightly refuses.
    expect(
      await waitFor(async () => {
        const list = await systemProcessTable().list();
        const server = list === "lookup-failed" ? undefined : list.find((p) => p.pid === serverPid);
        return list !== "lookup-failed" && server !== undefined && serverHoldsOnlyControl(server, list, mySocket)
          && !list.some((p) => p.ppid === serverPid);
      }, 15000),
    ).toBe(true);
    const result = await endIdleLegacyServers(deps());
    expect(result.ended).toBe(1);
    expect(await waitFor(async () => (await systemProcessTable().read(serverPid)) === null)).toBe(true);
  });

  test.skipIf(realSkip)("a server of ANOTHER private socket with only a control session is left running", async () => {
    const otherName = `${SOCKET}-other`;
    const spawn = (...args: string[]) => Bun.spawnSync([REAL_TMUX!, "-f", "/dev/null", "-L", otherName, ...args], {
      env: { ...process.env, TMUX_TMPDIR: TMUX_TMP, TMUX: "" },
      stdin: "ignore",
    });
    try {
      expect(spawn("start-server", ";", "set-option", "-g", "exit-empty", "off", ";", "set-option", "-g", "remain-on-exit", "on", ";", "new-session", "-d", "-s", "_agetor-ctl", "sleep 0.5").exitCode).toBe(0);
      await Bun.sleep(900);
      const result = await endIdleLegacyServers(deps());
      expect(result.ended).toBe(0);
      expect(spawn("has-session", "-t", "_agetor-ctl").exitCode).toBe(0); // still there
    } finally {
      spawn("kill-server"); // the one this test started
    }
  });
});
