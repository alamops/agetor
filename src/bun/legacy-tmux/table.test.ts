// T81 (docs/plans/agent-host-claude-sdk.md section 7.5): the table of old tmux and psmux tasks after the update, row by row,
// and the proof that matters most: a process or session of SOMEONE ELSE that merely looks like ours is never touched.
//
// The thirteen rows of 7.5 are each covered by a named test of the T54 files (read, not assumed). The rule behind them is the
// plan's: legacy never signals anything this instance did not record (pid, start time and command line are read again before
// every signal), and never enumerates-and-kills by pattern. Those two are what the real-process test at the bottom of this file
// shows with real processes, not with the in-memory table the rest of the folder uses.
//
//   Row 1  one-shot run, process alive                       logs.test.ts "codex: found by its open log, the output is loaded, the end
//                                                            settles it and the leftover process is ended"; index.test.ts "a one-shot run: the
//                                                            handle settles when the log ends; nothing is queued behind it afterwards"
//   Row 2  one-shot, process gone, log has the end           logs.test.ts "the process goes after writing its end: the real result, no sentinel"
//                                                            and "codex completed" / "gemini failed" / "copilot: its result, and its exit file"
//   Row 3  one-shot, process gone, no end                    logs.test.ts "the process goes mid-turn with no end: the old build's sentinel, and
//                                                            the run fails" and "orphan, and what the log holds is loaded first"
//   Row 4  Claude turn running                               claude.test.ts "the end of the turn settles the run, then claude (idle, nothing
//                                                            running) is ended, verified"; index.test.ts "a Claude turn running: a handle (done,
//                                                            kill, writeInput), the note, and the gate for a new message"
//   Row 5  Claude waiting on a question                      claude.test.ts "an unanswered question in the transcript: the question is loaded,
//                                                            claude is ended, the run settles"
//   Row 6  Claude waiting on a permission                    claude.test.ts "a tool call with no result stays followed, for as long as it likes;
//                                                            Stop ends it" (a permission looks like that: no clock ends it) and index.test.ts "a
//                                                            Claude turn running ..." (the note "Started before the update. If it looks stuck, ...")
//   Row 7  turn over, background work still running          claude.test.ts "a tool shell of claude keeps it; when the shell is gone, claude is
//                                                            ended" and "a running subagent keeps it too; the process table alone does not decide"
//   Row 8  Claude idle, no background work                   claude.test.ts "only the idle one whose session id is known is ended";
//                                                            index.test.ts "an idle Claude of this database is ended, then the server with only the
//                                                            control session goes"
//   Row 9  Stop, delete, archive, switch, Stop all and quit  index.test.ts "a one-shot run alive: Stop ends its process, verified, through
//                                                            dropLegacyTask (delete, archive, switch)", "endAllLegacy (Stop all and quit) ends
//                                                            every held session" and "a plain quit or a daemon stop keeps a followed old session
//                                                            working (7.5); only an explicit stop-tasks choice ends it"
//   Row 10 new message for such a task                       claude.test.ts "a new message for the task waits on whenGone (the old session is
//                                                            still there)"; claude-sdk-driver.test.ts "a message for a task whose old session still
//                                                            works is saved with its raw text and waits; an idle-only send is refused; it goes
//                                                            through a host when the old session is gone"; orchestrator-oneshot-host.test.ts (the
//                                                            old one-shot's queue gate)
//   Row 11 OpenCode server                                   index.test.ts "the server process is found by its log below our tmux, ended verified,
//                                                            and the idle tmux server goes with it"; the second test of this file for a look-alike
//   Row 12 a process that fails a check                      processes.test.ts "a pid reused by another process (another start time) is never
//                                                            signalled", "a changed command line is left alone and noted by pid only, never with
//                                                            the command line", "a process table that cannot be read leaves everything alone"
//   Row 13 the tmux server                                   processes.test.ts "only the control session left: the server is ended, and nothing
//                                                            else", "a live agent below it: the server is kept and nothing is signalled", "a server
//                                                            of another socket, a control client, and an attached client are never ended"
//
// Windows: the real-process tests below need POSIX `exec -a` and a process table `ps` reads; they are skipped there (the plan's
// Windows column, row g of T02, is the in-memory tests above, which run everywhere).

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";

setDefaultTimeout(60_000);
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const WINDOWS_SKIP = process.platform === "win32";

const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "agt-t81-legacy-")));
const DATA = path.join(ROOT, "data");
const CONFIG = path.join(ROOT, "config");
const CWD = path.join(ROOT, "work");
mkdirSync(DATA, { recursive: true });

const legacy = await import("./index.ts");
const { systemProcessDeps } = await import("./processes.ts");
const { jsonlPathFor } = await import("../claude-session-path.ts");
const { coreSpawn } = await import("../core-spawn.ts");
const { systemProcessTable } = await import("../host/process-tree.ts");
const { rmTestRoot } = await import("../test-data-dir.ts");

/** Every root process this file started (the launcher shells) and every pid a launcher wrote down. */
const started: Array<{ pid: number; token: string }> = [];

afterAll(async () => {
  // Each pid below was recorded when it was started; it is signalled only while its command line still carries this
  // test's own random token (a pid reused by something else is left alone).
  const table = systemProcessTable();
  for (const s of started) {
    const proc = await table.read(s.pid);
    if (proc && proc !== "lookup-failed" && proc.cmd.includes(s.token)) {
      try { process.kill(s.pid, "SIGKILL"); } catch { /* gone */ }
    }
  }
  rmTestRoot(ROOT, DATA);
});

const uuid = (): string => crypto.randomUUID();
const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
async function until(check: () => boolean | Promise<boolean>, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

/**
 * Start a real process whose command line (what `ps` shows, which is what legacy reads) is `cmdline`, orphaned to init like a
 * tmux server, with optionally one child of its own whose command line is `childCmd`. Returns the pids the launcher wrote down.
 * `token` is part of every command line and is how cleanup recognises its own processes before it signals one.
 */
async function startProcess(opts: { cmdline: string; childCmd?: string; token: string; daemon?: boolean }): Promise<{ pid: number; childPid: number | null }> {
  const dir = mkdtempSync(path.join(ROOT, "p-"));
  const pidFile = path.join(dir, "pid");
  const childFile = path.join(dir, "child");
  const q = (x: string): string => JSON.stringify(x);
  let script: string;
  if (opts.daemon === false) {
    script = `( exec -a ${q(opts.cmdline)} sleep 300 ) & echo $! > ${q(pidFile)}`;
  } else {
    // A server that reaps its children, as tmux does (a bare `sleep` would leave the ended Claude as a zombie below it for ever):
    // a shell that waits, then sleeps in a `read` on its own pipe so it never has a child of its own but the one it was given.
    const inner = path.join(dir, "inner.sh");
    const child = opts.childCmd ? `( exec -a ${q(opts.childCmd)} sleep 300 ) &\necho $! > ${q(childFile)}\n` : "";
    writeFileSync(inner, `mkfifo ${q(path.join(dir, "fifo"))}\nexec 3<> ${q(path.join(dir, "fifo"))}\n${child}while :; do wait; read -t 1 -u 3; done\n`);
    // `( ... ) &` and the launcher's own exit: the server is a child of init when the launcher is gone, as a tmux daemon is.
    script = `( exec -a ${q(opts.cmdline)} bash ${q(inner)} ) & echo $! > ${q(pidFile)}`;
  }
  const launcher = coreSpawn(["bash", "-c", script], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
  await launcher.exited;
  await until(() => existsSync(pidFile) && (!opts.childCmd || opts.daemon === false || existsSync(childFile)), 10_000, "the launcher's pid files");
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  const childPid = opts.childCmd && opts.daemon !== false ? Number(readFileSync(childFile, "utf8").trim()) : null;
  started.push({ pid, token: opts.token });
  if (childPid !== null) started.push({ pid: childPid, token: opts.token });
  return { pid, childPid };
}

/** The process shows its own command line to `ps`, and sits where it should (ppid 1 for the orphaned one). */
async function seen(pid: number, token: string): Promise<boolean> {
  const p = await systemProcessTable().read(pid);
  return !!p && p !== "lookup-failed" && p.cmd.includes(token);
}

const SID_OURS = uuid();
function transcript(sessionId: string, ...lines: unknown[]): string {
  const file = jsonlPathFor(CWD, sessionId, CONFIG);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, lines.map((l) => JSON.stringify(l) + "\n").join(""));
  return file;
}
const atRest = [
  { type: "user", uuid: "u1", timestamp: new Date().toISOString(), message: { role: "user", content: "go" } },
  { type: "assistant", uuid: "a9", timestamp: new Date().toISOString(), message: { id: "m9", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "done" }] } },
];

describe.skipIf(WINDOWS_SKIP)("7.5: real processes, ours and look-alikes of someone else", () => {
  test("the idle sweep ends the idle Claude below OUR server and our server, and nothing that only looks like them", async () => {
    // Our socket is a name nobody else has. A real tmux is never started: the table only needs command lines.
    const token = uuid().slice(0, 8);
    const ours = `agetor-t81-${token}`;
    const other = `agetor-t81-other-${token}`;
    const identity = { name: ours, path: null };
    const sidOther = uuid();
    const sidBare = uuid();
    const sidDefault = uuid();

    // OURS: a server of our socket (orphaned, like the daemon), an idle Claude of this database below it.
    const ourServer = await startProcess({ token, cmdline: `tmux -L ${ours} new-session -d -s agetor-old-${token}`, childCmd: `claude --session-id ${SID_OURS} ${token}` });
    // LOOK-ALIKES, each with a Claude of a session this database KNOWS (so only the identity, not the id, keeps it safe):
    //  1. a server of ANOTHER socket, its Claude carrying OUR session id
    const otherServer = await startProcess({ token, cmdline: `tmux -L ${other} new-session -d -s agetor-old-${token}`, childCmd: `claude --session-id ${SID_OURS} ${token}` });
    //  2. a server of ANOTHER socket with a Claude of a known session of its own
    const otherServer2 = await startProcess({ token, cmdline: `tmux -L ${other} new-session -d -s agetor-x2-${token}`, childCmd: `claude --session-id ${sidOther} ${token}` });
    //  3. the DEFAULT tmux socket (someone's own tmux), a known session below it
    const defaultServer = await startProcess({ token, cmdline: `tmux new-session -d -s agetor-mine-${token}`, childCmd: `claude --session-id ${sidDefault} ${token}` });
    //  4. a Claude of a known session with NO tmux at all above it (a person's terminal, or the new host's agent)
    const bare = await startProcess({ token, cmdline: `claude --resume ${sidBare} ${token}`, daemon: false });
    //  5. something that only SPELLS our socket: another program with our server's words as arguments
    const spelling = await startProcess({ token, cmdline: `echo tmux -L ${ours} new-session -d -s agetor-x ${token}`, childCmd: `claude --session-id ${uuid()} ${token}` });
    //  6. our look-alike server's name in the title form of ANOTHER socket path
    const titleOther = await startProcess({ token, cmdline: `tmux: server (/private/tmp/tmux-501/${other})`, childCmd: `claude --session-id ${uuid()} ${token}` });

    const everything = [ourServer, otherServer, otherServer2, defaultServer, bare, spelling, titleOther];
    for (const p of everything) await until(() => seen(p.pid, token), 10_000, `process ${p.pid} to show its command line`);
    for (const p of everything) if (p.childPid !== null) await until(() => seen(p.childPid!, token), 10_000, `child ${p.childPid} to show its command line`);

    // The sweep reads the real process table, with our identity; the database's side is injected (it knows every session above).
    const known = new Set([SID_OURS, sidOther, sidDefault, sidBare]);
    const sessionOf = (cmd: string): string | null => /--(?:session-id|resume) ([0-9a-f-]{36})/.exec(cmd)?.[1] ?? null;
    void sessionOf;
    const file = transcript(SID_OURS, ...atRest);
    transcript(sidOther, ...atRest);
    transcript(sidDefault, ...atRest);
    transcript(sidBare, ...atRest);
    const out = await legacy.sweepLegacyTmux({
      process: { ...systemProcessDeps(DATA), identity, termWaitMs: 2_000 },
      dataDirPath: DATA,
      hasRunningSubagents: async () => false,
      taskIdsForSession: async (sid) => (known.has(sid) ? [`task-${sid.slice(0, 8)}`] : []),
      runLineUuids: async () => new Set(),
      transcriptsOf: async (sid) => [jsonlPathFor(CWD, sid, CONFIG)],
    });
    void file;

    // Ours: the Claude below our server, then our server (only it held anything).
    expect(out.claude.ended).toBe(1);
    expect(out.servers.ended).toBe(1);
    await until(() => !alive(ourServer.childPid!) && !alive(ourServer.pid), 10_000, "our Claude and our server to be gone");

    // Everything that only looked like ours is exactly as it was: alive, with the same command line.
    for (const p of [otherServer, otherServer2, defaultServer, bare, spelling, titleOther]) {
      expect(alive(p.pid)).toBe(true);
      expect(await seen(p.pid, token)).toBe(true);
      if (p.childPid !== null) {
        expect(alive(p.childPid)).toBe(true);
        expect(await seen(p.childPid, token)).toBe(true);
      }
    }
  });

  test("an adopted OpenCode server is ended through our tmux server only: someone else's process naming the same log is left alone", async () => {
    const token = uuid().slice(0, 8);
    const ours = `agetor-t81-${token}`;
    const other = `agetor-t81-other-${token}`;
    const identity = { name: ours, path: null };
    const logPath = path.join(DATA, "opencode-servers", `h-${token}.log`);

    const ourServer = await startProcess({ token, cmdline: `tmux -L ${ours} new-session -d -s agetor-oc-${token}`, childCmd: `opencode serve --port 0 --print-logs ${logPath} ${token}` });
    // A server of another socket whose opencode names the SAME log path, and an opencode with no tmux above it at all.
    const otherServer = await startProcess({ token, cmdline: `tmux -L ${other} new-session -d -s agetor-oc2-${token}`, childCmd: `opencode serve --port 0 --print-logs ${logPath} ${token}` });
    const bare = await startProcess({ token, cmdline: `opencode serve --port 0 --print-logs ${logPath} ${token}`, daemon: false });
    for (const p of [ourServer, otherServer, bare]) await until(() => seen(p.pid, token), 10_000, `process ${p.pid} to show its command line`);
    for (const p of [ourServer, otherServer]) await until(() => seen(p.childPid!, token), 10_000, `child ${p.childPid} to show its command line`);

    const outcome = await legacy.endLegacyOpencodeServer(
      { harnessId: "h", logPath },
      {
        process: { ...systemProcessDeps(DATA), identity, termWaitMs: 2_000 },
        dataDirPath: DATA,
        hasRunningSubagents: async () => false,
        taskIdsForSession: async () => [],
        runLineUuids: async () => new Set(),
        transcriptsOf: async () => [],
      },
    );
    expect(outcome).toBe("ended");
    await until(() => !alive(ourServer.childPid!) && !alive(ourServer.pid), 10_000, "our opencode and our server to be gone");
    for (const p of [otherServer, bare]) {
      expect(alive(p.pid)).toBe(true);
      if (p.childPid !== null) expect(alive(p.childPid)).toBe(true);
    }
  });
});
