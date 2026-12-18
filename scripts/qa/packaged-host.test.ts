// Tests of the pure parts of scripts/qa/packaged-host.ts: argument parsing, the skip reasons, the expectation comparisons, artifact names,
// the process-table rules that decide what a Force Quit may touch, the update server's path rule and the build guards. Nothing here starts a
// process, a core or an app.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, test } from "bun:test";

// Pinned before anything is imported, as every test file of this repo does: the harness reaches the data and config folders of the user.
const root = mkdtempSync(path.join(tmpdir(), "aqa-test-"));
process.env.HOME = path.join(root, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(root, "claude");
process.env.CODEX_HOME = path.join(root, "codex");
process.env.AGETOR_DATA_DIR = path.join(root, "data");
afterAll(() => rmSync(root, { recursive: true, force: true }));

const lib = await import("./packaged-host-lib.ts");
const { ARTIFACTS_DIR } = await import("../artifacts-dir.ts");
const {
  EXIT, CASES, parseArgs, exitCodeFor, skipReasonFor, formatSkip, updateBaseUrlMatches, screenshotPlan, formatScreenshotLine, powershellScreenshotScript,
  timestampForPath, sanitizeSegment, artifactRunDir, artifactsBase, evaluateContinuity, evaluateNoLeftovers, evaluateCloseTime, hostStopBudgetMs, HOST_STOP_MARGIN_MS, evaluateUpdate, verdictOf,
  formatResultLine, sleepMarker, countAgentLaunches, countMessageReceipts, countNotifierPosts, windowsCmdShim, descendants, forceQuitTargets, sameProcessAlive, mayEndRecorded,
  resolveUpdatePath, findUpdateJson, terminalProbe, resizeProbe, terminalOutputHas, notarizeBlocksBuild, buildEnv, pickSigningIdentity, variantsFor, resolveTurnMs,
  LOGIN_ITEM_LABELS, CANARY_API_PORT,
} = lib;
type SkipFacts = import("./packaged-host-lib.ts").SkipFacts;
type TaskSnapshot = import("./packaged-host-lib.ts").TaskSnapshot;
type AppFacts = import("./packaged-host-lib.ts").AppFacts;

function args(argv: string[]) {
  const r = parseArgs(argv);
  if (!r.ok) throw new Error(`parse failed: ${r.error}`);
  return r.args;
}

function err(argv: string[]): string {
  const r = parseArgs(argv);
  if (r.ok) throw new Error("expected a parse error");
  return r.error;
}

describe("parseArgs", () => {
  test("one command per case and the two extras", () => {
    for (const c of [...CASES, "all", "build"]) expect(args([c]).command as string).toBe(c);
  });

  test("defaults: packaged target, both backgrounds, both quits, ten tasks", () => {
    const a = args(["k6"]);
    expect(a).toMatchObject({ target: "packaged", background: "both", quit: "both", tasks: 10, updatePort: 4399, closeLimitMs: 20000, dryRun: false, app: null, turnMs: null });
  });

  test("a flag takes its value after a space or an equals sign", () => {
    const a = args(["k12", "--tasks", "3", "--turn-ms=1500", "--target=source", "--artifacts", "/tmp/x", "--dry-run", "--keep"]);
    expect(a).toMatchObject({ tasks: 3, turnMs: 1500, target: "source", artifactsDir: "/tmp/x", dryRun: true, keep: true });
  });

  test("--help needs no command", () => {
    const a = args(["--help"]);
    expect(a.help).toBe(true);
  });

  test("rejects what it cannot understand", () => {
    expect(err([])).toContain("no command");
    expect(err(["k99"])).toContain('unknown command "k99"');
    expect(err(["k6", "k7"])).toContain("one command only");
    expect(err(["k6", "--nope"])).toContain("unknown option --nope");
    expect(err(["k12", "--tasks"])).toContain("--tasks");
    expect(err(["k12", "--tasks", "ten"])).toContain("whole number");
    expect(err(["k12", "--tasks", "0"])).toContain("between 1 and");
    expect(err(["k6", "--target", "cloud"])).toContain("--target");
    expect(err(["k6", "--background", "maybe"])).toContain("--background");
    expect(err(["k6", "--quit", "kill"])).toContain("--quit");
    expect(err(["k6", "--dry-run=yes"])).toContain("takes no value");
  });

  test("a tenth task is the default and the turn default follows the target", () => {
    expect(resolveTurnMs(args(["k6"]))).toBe(90_000);
    expect(resolveTurnMs(args(["k6", "--target", "source"]))).toBe(30_000);
    expect(resolveTurnMs(args(["k6", "--turn-ms", "5000"]))).toBe(5_000);
  });
});

describe("exit codes", () => {
  test("pass, fail, skipped and empty are four different codes", () => {
    expect(new Set(Object.values(EXIT)).size).toBe(4);
    expect(exitCodeFor([{ verdict: "PASS" }, { verdict: "PASS" }])).toBe(EXIT.PASS);
    expect(exitCodeFor([{ verdict: "PASS" }, { verdict: "SKIPPED" }])).toBe(EXIT.SKIPPED);
    expect(exitCodeFor([{ verdict: "SKIPPED" }, { verdict: "FAIL" }])).toBe(EXIT.FAIL);
    expect(exitCodeFor([])).toBe(EXIT.USAGE);
  });

  test("a skip is neither success nor failure", () => {
    expect(EXIT.SKIPPED).not.toBe(EXIT.PASS);
    expect(EXIT.SKIPPED).not.toBe(EXIT.FAIL);
  });
});

const goodApp: AppFacts = {
  exists: true,
  channel: "canary",
  baseUrl: "http://127.0.0.1:4399",
  hash: "aaa",
  executable: "/Applications/Agetor-canary.app/Contents/MacOS/launcher",
  inApplications: true,
  signed: true,
};

function facts(over: Partial<Omit<SkipFacts, "args">> & { args?: Partial<SkipFacts["args"]> } = {}): SkipFacts {
  const { args: a, ...rest } = over;
  return {
    platform: "darwin",
    args: { target: "packaged", app: "/Applications/Agetor-canary.app", updateDir: "/u", updatePort: 4399, dataDir: null, port: null, background: "both", ...a },
    app: goodApp,
    update: { exists: true, hash: "bbb" },
    tools: { launchctl: true },
    portBusy: false,
    ...rest,
  };
}

describe("skipReasonFor", () => {
  test("a fully equipped macOS machine skips nothing", () => {
    for (const c of CASES) expect(skipReasonFor(c, facts(), { background: c === "k7" || c === "k8" })).toBeNull();
  });

  test("K7 is macOS only, whatever else is true", () => {
    expect(skipReasonFor("k7", facts({ platform: "win32" }), { background: true })).toContain("macOS only");
    expect(skipReasonFor("k7", facts({ platform: "linux", args: { target: "source" } }), { background: true })).toContain("macOS only");
  });

  test("no --app is a skip that names the build command", () => {
    const r = skipReasonFor("k6", facts({ args: { app: null }, app: null }));
    expect(r).toContain("no packaged build");
    expect(r).toContain("packaged-host.ts build");
  });

  test("a missing, unreadable or non-canary app is skipped with the exact reason", () => {
    expect(skipReasonFor("k6", facts({ app: { ...goodApp, exists: false } }))).toContain("does not exist");
    expect(skipReasonFor("k6", facts({ app: { ...goodApp, channel: null } }))).toContain("version.json");
    expect(skipReasonFor("k6", facts({ app: { ...goodApp, channel: "stable" } }))).toContain('"stable" build');
    expect(skipReasonFor("k6", facts({ app: { ...goodApp, executable: null } }))).toContain("no launcher");
  });

  test("a busy canary port is a skip, never a reason to touch what answers there", () => {
    const r = skipReasonFor("k6", facts({ portBusy: true }));
    expect(r).toContain(String(CANARY_API_PORT));
    expect(r).toContain("nothing here signals");
  });

  test("background mode needs a signed app in an Applications folder and the channel's own folder and port", () => {
    const bg = { background: true };
    expect(skipReasonFor("k6", facts({ app: { ...goodApp, signed: false } }), bg)).toContain("not signed");
    expect(skipReasonFor("k6", facts({ app: { ...goodApp, signed: null } }), bg)).toContain("not signed");
    expect(skipReasonFor("k6", facts({ app: { ...goodApp, inApplications: false } }), bg)).toContain("outside /Applications");
    expect(skipReasonFor("k6", facts({ args: { dataDir: "/x" } }), bg)).toContain("drop --data-dir");
    expect(skipReasonFor("k6", facts({ args: { port: 5000 } }), bg)).toContain("drop --data-dir and --port");
    expect(skipReasonFor("k7", facts({ tools: { launchctl: false } }), bg)).toContain("launchctl");
    // the same app without background mode is fine
    expect(skipReasonFor("k6", facts({ app: { ...goodApp, signed: false, inApplications: false } }))).toBeNull();
  });

  test("K9 needs update artifacts, a build A pointing at the local server, and a different build B", () => {
    expect(skipReasonFor("k9", facts({ args: { updateDir: null } }))).toContain("no update artifacts");
    expect(skipReasonFor("k9", facts({ update: { exists: false, hash: null } }))).toContain("does not exist");
    expect(skipReasonFor("k9", facts({ update: { exists: true, hash: null } }))).toContain("no readable canary update json");
    expect(skipReasonFor("k9", facts({ app: { ...goodApp, baseUrl: "https://example.com/u" } }))).toContain("looks for updates at https://example.com/u");
    expect(skipReasonFor("k9", facts({ app: { ...goodApp, baseUrl: null } }))).toContain("(nothing)");
    expect(skipReasonFor("k9", facts({ update: { exists: true, hash: "aaa" } }))).toContain("same bundle hash");
    expect(skipReasonFor("k9", facts({ args: { dataDir: "/x" } }))).toContain("starts again by itself");
  });

  test("an installer zip that is not installed yet cannot be judged by what only an install says", () => {
    const zip: AppFacts = { ...goodApp, executable: null, baseUrl: null, hash: null, channel: "canary", pendingInstall: true };
    expect(skipReasonFor("k9", facts({ platform: "win32", app: zip }))).toBeNull();
  });

  test("source target: what needs launchd, two builds or a login item is skipped, the rest runs", () => {
    const src = (o: Partial<Omit<SkipFacts, "args">> = {}) => facts({ args: { target: "source", app: null }, app: null, update: null, ...o });
    expect(skipReasonFor("k6", src())).toBeNull();
    expect(skipReasonFor("k8", src(), { background: false })).toBeNull();
    expect(skipReasonFor("k12", src())).toBeNull();
    expect(skipReasonFor("terminal", src())).toBeNull();
    expect(skipReasonFor("k7", src(), { background: true })).toContain("launchd");
    expect(skipReasonFor("k9", src())).toContain("two packaged canary builds");
    expect(skipReasonFor("k6", src(), { background: true })).toContain("login item");
    expect(skipReasonFor("k6", src({ platform: "win32" }))).toContain("shebang");
  });

  test("formatSkip is the line a report greps for", () => {
    expect(formatSkip("k7", "no launchd")).toBe("SKIPPED: k7: no launchd");
    expect(formatSkip("k6", "x", "bg-on-quit")).toBe("SKIPPED: k6 [bg-on-quit]: x");
    expect(formatResultLine({ name: "k9", verdict: "SKIPPED", detail: "why" })).toBe("SKIPPED: k9: why");
    expect(formatResultLine({ name: "k9", variant: "bg-off", verdict: "PASS" })).toBe("PASS: k9 [bg-off]");
  });
});

describe("updateBaseUrlMatches", () => {
  test("only the local http server of this run's port counts", () => {
    expect(updateBaseUrlMatches("http://127.0.0.1:4399", 4399)).toBe(true);
    expect(updateBaseUrlMatches("http://localhost:4399/", 4399)).toBe(true);
    expect(updateBaseUrlMatches("http://127.0.0.1:4400", 4399)).toBe(false);
    expect(updateBaseUrlMatches("https://127.0.0.1:4399", 4399)).toBe(false);
    expect(updateBaseUrlMatches("http://example.com:4399", 4399)).toBe(false);
    expect(updateBaseUrlMatches("http://127.0.0.1:4399/releases", 4399)).toBe(false);
    expect(updateBaseUrlMatches("not a url", 4399)).toBe(false);
    expect(updateBaseUrlMatches(null, 4399)).toBe(false);
  });
});

describe("screenshots", () => {
  test("macOS uses screencapture, Windows uses PowerShell", () => {
    expect(screenshotPlan("darwin", "packaged", { screencapture: true, powershell: false }).tool).toBe("screencapture");
    expect(screenshotPlan("win32", "packaged", { screencapture: false, powershell: true }).tool).toBe("powershell");
  });

  test("everything else is a clear 'screenshot not available: reason' line", () => {
    const missing = screenshotPlan("darwin", "packaged", { screencapture: false, powershell: false });
    expect(missing.tool).toBeNull();
    expect(formatScreenshotLine(missing.reason)).toBe("screenshot not available: screencapture was not found on PATH");
    expect(screenshotPlan("win32", "packaged", { screencapture: true, powershell: false }).reason).toContain("powershell.exe");
    expect(screenshotPlan("linux", "packaged", { screencapture: true, powershell: true }).reason).toContain("linux");
    expect(screenshotPlan("darwin", "source", { screencapture: true, powershell: true }).reason).toContain("no window");
    expect(formatScreenshotLine(null, "a.png")).toBe("screenshot: a.png");
  });

  test("the PowerShell script saves a PNG and doubles a quote in the path", () => {
    const s = powershellScreenshotScript("C:\\o'brien\\a.png");
    expect(s).toContain("CopyFromScreen");
    expect(s).toContain("Save('C:\\o''brien\\a.png'");
  });
});

describe("artifact names", () => {
  const when = new Date("2026-12-08T10:15:00.123Z");

  test("timestamp is sortable and path safe", () => {
    expect(timestampForPath(when)).toBe("20261208T101500Z");
  });

  test("a segment keeps only safe characters and is never empty", () => {
    expect(sanitizeSegment("K6 / bg-on?")).toBe("k6-bg-on");
    expect(sanitizeSegment("../..")).toBe("..-..");
    expect(sanitizeSegment("///")).toBe("x");
  });

  // Paths are built with this platform's separator (a backslash on Windows), so the expectations are too.
  test("one folder per case and variant, under the base", () => {
    expect(artifactRunDir("/b", "k6", "darwin", when, "bg-on-force")).toBe(path.join("/b", "20261208T101500Z-darwin-k6-bg-on-force"));
    expect(artifactRunDir("/b", "k12", "win32", when)).toBe(path.join("/b", "20261208T101500Z-win32-k12"));
    // A variant with separators and dots stays one folder directly under the base.
    const odd = artifactRunDir("/b", "k6", "darwin", when, "x/../y");
    expect(path.dirname(odd)).toBe(path.join("/b"));
    expect(path.basename(odd)).toBe("20261208T101500Z-darwin-k6-x-..-y");
    expect(path.relative(path.join("/b"), odd).split(path.sep)).toHaveLength(1);
  });

  test("the default base sits under the build-output folder of scripts/artifacts-dir.ts; --artifacts overrides it", () => {
    expect(ARTIFACTS_DIR).toBe(
      process.platform === "win32" ? "artifacts-win" : process.platform === "linux" ? "artifacts-linux" : "artifacts",
    );
    expect(artifactsBase("/repo", null)).toBe(path.join("/repo", ARTIFACTS_DIR, "qa", "packaged-host"));
    expect(artifactsBase("/repo", "/elsewhere")).toBe(path.resolve("/elsewhere"));
  });
});

function snap(over: Partial<TaskSnapshot> = {}): TaskSnapshot {
  return {
    taskId: "t1",
    runs: [{ id: "r1", status: "running" }],
    hostId: "h1",
    hostPid: 100,
    agentPid: 101,
    hostAlive: true,
    agentAlive: true,
    exitEvents: 0,
    agentLaunches: 1,
    messageReceipts: 1,
    notifications: 0,
    ...over,
  };
}

const okAll = (cs: Array<{ ok: boolean }>) => cs.every((c) => c.ok);
const failed = (cs: Array<{ name: string; ok: boolean }>) => cs.filter((c) => !c.ok).map((c) => c.name);

describe("evaluateContinuity", () => {
  const closed = { hostAlive: true, agentAlive: true, hostPid: 100, agentPid: 101 };
  const done = snap({ runs: [{ id: "r1", status: "succeeded" }], exitEvents: 1, notifications: 1 });

  test("the same run on the same host that settles once with one notification passes", () => {
    const cs = evaluateContinuity({ label: "k6", before: snap(), closed, after: snap(), final: done, expect: "settles" });
    expect(okAll(cs)).toBe(true);
    expect(verdictOf(cs)).toBe("PASS");
  });

  test("each way a run can go wrong fails its own check", () => {
    const run = (o: { closed?: typeof closed; after?: TaskSnapshot; final?: TaskSnapshot }) =>
      failed(evaluateContinuity({ label: "k6", before: snap(), closed: o.closed ?? closed, after: o.after ?? snap(), final: o.final ?? done, expect: "settles" }));
    expect(run({ closed: { ...closed, hostAlive: false } })).toEqual(["k6: host and agent run while nothing is attached"]);
    expect(run({ final: { ...done, runs: [{ id: "r2", status: "succeeded" }] } })).toContain("k6: still the same single run");
    expect(run({ final: { ...done, runs: [{ id: "r1", status: "failed" }] } })).toContain("k6: the run is running or succeeded, never failed or orphaned");
    expect(run({ final: { ...done, runs: [{ id: "r1", status: "orphaned" }] } })).toContain("k6: the run is running or succeeded, never failed or orphaned");
    expect(run({ final: { ...done, hostId: "h2" } })).toContain("k6: same host id");
    expect(run({ final: { ...done, hostPid: 200 } })).toContain("k6: same host process");
    expect(run({ final: { ...done, agentLaunches: 2 } })).toContain("k6: the agent was not started again");
    expect(run({ final: { ...done, exitEvents: 2 } })).toContain("k6: settled exactly once");
    expect(run({ final: { ...done, exitEvents: 0 } })).toContain("k6: settled exactly once");
    expect(run({ final: { ...done, messageReceipts: 2 } })).toContain("k6: the message reached the agent once");
    expect(run({ final: { ...done, notifications: 2 } })).toContain("k6: one notification");
    expect(run({ final: { ...done, notifications: 0 } })).toContain("k6: one notification");
  });

  test("a notification that nothing could measure is not checked, never counted as one", () => {
    const cs = evaluateContinuity({ label: "k8", before: snap(), closed, after: snap(), final: { ...done, notifications: null }, expect: "settles" });
    expect(cs.some((c) => c.name.includes("notification"))).toBe(false);
    expect(okAll(cs)).toBe(true);
  });

  test("a task that has no end must keep running with its host and agent", () => {
    const keep = (after: TaskSnapshot) => evaluateContinuity({ label: "k9 codex", before: snap(), closed: null, after, final: null, expect: "keeps-running" });
    expect(okAll(keep(snap()))).toBe(true);
    expect(failed(keep(snap({ runs: [{ id: "r1", status: "succeeded" }] })))).toContain("k9 codex: the run is running, never failed or orphaned");
    expect(failed(keep(snap({ agentAlive: false })))).toContain("k9 codex: host and agent still run");
  });

  test("a task that never started its agent does not pass", () => {
    const before = snap({ agentLaunches: 0 });
    expect(failed(evaluateContinuity({ label: "x", before, closed, after: before, final: { ...done, agentLaunches: 0 }, expect: "settles" }))).toContain("x: the agent was not started again");
  });

  test("an empty set of checks is never a PASS", () => {
    expect(verdictOf([])).toBe("FAIL");
  });
});

describe("other expectations", () => {
  test("no leftovers", () => {
    expect(okAll(evaluateNoLeftovers("k12", []))).toBe(true);
    const cs = evaluateNoLeftovers("k12", [{ role: "agent", pid: 7 }, { role: "host", pid: 6 }]);
    expect(okAll(cs)).toBe(false);
    expect(cs[0]!.detail).toBe("agent pid 7, host pid 6");
  });

  test("a stopped host is given its whole stop sequence before it counts as left behind", () => {
    const clocks = { stopCallDeadlineMs: 4_000, interruptSettleMs: 1_500, stdinCloseGraceMs: 2_000, termWaitMs: 500, pipeDrainMs: 500, exitFlushMs: 500 };
    // interrupt deadline + settle + the agent's grace after the session closes + two SIGTERM waits + drain + flush + margin
    expect(hostStopBudgetMs(clocks)).toBe(4_000 + 1_500 + 2_000 + 1_000 + 500 + 500 + HOST_STOP_MARGIN_MS);
    // The agent's own grace alone (what the source target measured, ~2.5 s) is well inside it; every clock counts.
    expect(hostStopBudgetMs(clocks)).toBeGreaterThan(clocks.stdinCloseGraceMs + clocks.termWaitMs);
    for (const key of Object.keys(clocks) as Array<keyof typeof clocks>) {
      expect(hostStopBudgetMs({ ...clocks, [key]: clocks[key] + 1_000 })).toBeGreaterThan(hostStopBudgetMs(clocks));
    }
  });

  test("the close limit is inclusive", () => {
    expect(okAll(evaluateCloseTime("k12", 20000, 20000))).toBe(true);
    expect(okAll(evaluateCloseTime("k12", 20001, 20000))).toBe(false);
  });

  test("the update changed the bundle and the core process", () => {
    const base = { hashBefore: "a", hashAfter: "b", hashExpected: "b", corePidBefore: 1, corePidAfter: 2 };
    expect(okAll(evaluateUpdate(base))).toBe(true);
    expect(failed(evaluateUpdate({ ...base, hashAfter: "a" }))).toEqual(["update: the app bundle is now build B"]);
    expect(failed(evaluateUpdate({ ...base, hashAfter: "c" }))).toEqual(["update: the app bundle is now build B"]);
    expect(failed(evaluateUpdate({ ...base, corePidAfter: 1 }))).toEqual(["update: a new core process serves"]);
    expect(failed(evaluateUpdate({ ...base, corePidAfter: null }))).toEqual(["update: a new core process serves"]);
  });
});

describe("the stub log", () => {
  const argv = (a: string[]) => ({ dir: "argv", argv: a });

  test("only the SDK's session launches count as an agent, not the probe or the version and auth calls", () => {
    const log = [
      argv(["auth", "status"]),
      argv(["--version"]),
      argv(["-p", "--input-format", "stream-json", "--no-session-persistence"]),
      argv(["--input-format", "stream-json", "--settings", "{}", "--no-session-persistence", "--strict-mcp-config"]),
      argv(["--output-format", "stream-json", "--input-format", "stream-json", "--session-id=abc"]),
      { dir: "exit", code: 0 },
    ];
    expect(countAgentLaunches(log)).toBe(1);
    expect(countAgentLaunches([...log, argv(["--input-format", "stream-json", "--session-id=def"])])).toBe(2);
  });

  test("a message receipt is a user message carrying the token, nothing else", () => {
    const user = (t: string) => ({ dir: "in", line: JSON.stringify({ type: "user", message: { content: t } }) });
    const log = [user("hello TOKEN-1"), user("another"), { dir: "in", line: JSON.stringify({ type: "control_request", note: "TOKEN-1" }) }, { dir: "in", line: "not json TOKEN-1" }, { dir: "out", line: "TOKEN-1" }];
    expect(countMessageReceipts(log, "TOKEN-1")).toBe(1);
    expect(countMessageReceipts([...log, user("again TOKEN-1")], "TOKEN-1")).toBe(2);
  });

  test("notifier posts are counted per task id", () => {
    const text = [
      JSON.stringify({ op: "post", id: "agetor.task.t1", kind: "waiting" }),
      JSON.stringify({ op: "post", id: "agetor.task.t1", kind: "succeeded" }),
      JSON.stringify({ op: "post", id: "agetor.task.t2", kind: "succeeded" }),
      JSON.stringify({ op: "remove", id: "agetor.task.t1" }),
      "{ torn",
      "",
      JSON.stringify({ op: "post", id: "agetor.task.t1", kind: "succeeded" }),
    ].join("\n");
    expect(countNotifierPosts(text, "t1")).toBe(2); // the "waiting" post is not an end-of-turn notification
    expect(countNotifierPosts(text, "t2")).toBe(1);
    expect(countNotifierPosts(text, "t3")).toBe(0);
  });

  test("the sleep marker is a whole number of at least one millisecond", () => {
    expect(sleepMarker(1500.9)).toBe("__stub_sleep_1500__");
    expect(sleepMarker(0)).toBe("__stub_sleep_1__");
  });

  test("the Windows shim runs the script with bun and passes the arguments on", () => {
    expect(windowsCmdShim("C:\\bun.exe", "C:\\stub.ts")).toBe('@echo off\r\n"C:\\bun.exe" "C:\\stub.ts" %*\r\n');
  });
});

describe("what a Force Quit may touch", () => {
  // 1 launcher: 2 core (3 host (4 agent (5 tool)), 6 terminal shell), 7 webview. 50 is an unrelated process with child 51.
  const rows: Array<[number, number]> = [[1, 999], [2, 1], [3, 2], [4, 3], [5, 4], [6, 2], [7, 1], [50, 1000], [51, 50]];
  const table = rows.map(([pid, ppid]) => ({ pid, ppid, start: `s${pid}` }));
  const launcher = { pid: 1, start: "s1" };
  const pidsOf = (t: Array<{ pid: number }>) => new Set(t.map((x) => x.pid));

  test("descendants walks the whole tree below a pid and not above it", () => {
    expect(new Set(descendants(1, table))).toEqual(new Set([2, 3, 4, 5, 6, 7]));
    expect(descendants(1, table)[0] === 2 || descendants(1, table)[0] === 7).toBe(true);
    expect(descendants(3, table)).toEqual([4, 5]);
    expect(descendants(5, table)).toEqual([]);
  });

  test("descendants does not loop on a cycle in the table", () => {
    expect(descendants(1, [...table, { pid: 1, ppid: 5 }]).length).toBe(6);
  });

  test("the launcher and its tree go; the host with its agent and tools stay", () => {
    expect(pidsOf(forceQuitTargets(launcher, table, new Set([3])))).toEqual(new Set([1, 2, 6, 7]));
  });

  test("each target carries the start time the live table showed", () => {
    const t = forceQuitTargets(launcher, table, new Set([3]));
    expect(t.find((x) => x.pid === 6)).toEqual({ pid: 6, start: "s6" });
  });

  test("a process outside the launcher's tree is never a target", () => {
    const t = pidsOf(forceQuitTargets(launcher, table, new Set([3])));
    expect(t.has(50)).toBe(false);
    expect(t.has(51)).toBe(false);
  });

  test("a launcher that is no longer in the live table yields no target at all", () => {
    expect(forceQuitTargets(launcher, table.filter((r) => r.pid !== 1), new Set())).toEqual([]);
  });

  test("a launcher pid reused by another process (same pid, different start time) yields no target, nor the reuser's children", () => {
    const reused = table.map((r) => (r.pid === 1 ? { ...r, start: "later" } : r));
    expect(forceQuitTargets(launcher, reused, new Set())).toEqual([]);
  });

  test("a launcher whose start time was never recorded yields no target", () => {
    expect(forceQuitTargets({ pid: 1, start: null }, table, new Set())).toEqual([]);
    expect(forceQuitTargets({ pid: 1, start: "" }, table, new Set())).toEqual([]);
    // even when the live table also shows no start time for that pid
    expect(forceQuitTargets({ pid: 1, start: "" }, table.map((r) => (r.pid === 1 ? { ...r, start: "" } : r)), new Set())).toEqual([]);
  });

  test("a recorded process is the same only with the same pid and start time", () => {
    expect(sameProcessAlive({ pid: 5, start: "Mon 10:00" }, { pid: 5, start: "Mon 10:00" })).toBe(true);
    expect(sameProcessAlive({ pid: 5, start: "Mon 10:00" }, { pid: 5, start: "Mon 11:00" })).toBe(false);
    expect(sameProcessAlive({ pid: 5, start: "x" }, { pid: 6, start: "x" })).toBe(false);
    expect(sameProcessAlive({ pid: 5, start: "x" }, null)).toBe(false);
  });

  test("a recorded pid is signalled only when its identity was recorded and still matches the live table", () => {
    const rec = { pid: 5, start: "Mon 10:00" };
    expect(mayEndRecorded(rec, { pid: 5, start: "Mon 10:00" })).toBe(true);
    // the pid was reused: same number, another start time
    expect(mayEndRecorded(rec, { pid: 5, start: "Mon 11:00" })).toBe(false);
    expect(mayEndRecorded(rec, { pid: 6, start: "Mon 10:00" })).toBe(false);
    // no such process, or the table could not be read
    expect(mayEndRecorded(rec, null)).toBe(false);
    expect(mayEndRecorded(rec, "lookup-failed")).toBe(false);
    // a state file without a start time: never on the pid alone, even when the live process also shows no start
    expect(mayEndRecorded({ pid: 5, start: null }, { pid: 5, start: "Mon 10:00" })).toBe(false);
    expect(mayEndRecorded({ pid: 5, start: "" }, { pid: 5, start: "" })).toBe(false);
    expect(mayEndRecorded({ pid: 5, start: null }, null)).toBe(false);
  });
});

describe("the update server's file rule", () => {
  test("a flat safe file name is served", () => {
    expect(resolveUpdatePath("/u", "/canary-macos-arm64-update.json")).toBe(path.join("/u", "canary-macos-arm64-update.json"));
    expect(resolveUpdatePath("/u", "/a.tar.zst")).toBe(path.join("/u", "a.tar.zst"));
  });

  test("a path, a traversal, an encoded one or an empty name is not", () => {
    for (const p of ["/", "", "x", "/../etc/passwd", "/a/b", "/%2e%2e%2fsecret", "/..", "/.", "/a%00b", "/%zz", "/a b", "/a\\b"]) {
      expect(resolveUpdatePath("/u", p)).toBeNull();
    }
  });

  test("the update json is found by its name, whatever the platform and arch", () => {
    expect(findUpdateJson(["a.tar.zst", "canary-macos-arm64-update.json", "stable-macos-arm64-update.json"])).toBe("canary-macos-arm64-update.json");
    expect(findUpdateJson(["canary-win-x64-update.json"])).toBe("canary-win-x64-update.json");
    expect(findUpdateJson(["stable-win-x64-update.json", "x.json"])).toBeNull();
  });
});

describe("the terminal probes", () => {
  test("the expected output is not part of the typed text, so an echo of the input cannot satisfy it", () => {
    for (const p of ["darwin", "win32", "linux"] as const) {
      const probe = terminalProbe(p);
      expect(probe.input).not.toContain(probe.expect);
    }
    expect(terminalProbe("win32").input.endsWith("\r\n")).toBe(true);
  });

  test("resize is measured with stty on POSIX and not at all on Windows", () => {
    expect(resizeProbe("darwin", 100, 30)).toEqual({ input: "stty size\n", expect: "30 100" });
    expect(resizeProbe("win32", 100, 30)).toBeNull();
  });

  test("output is searched across frames with escape sequences removed", () => {
    expect(terminalOutputHas(["\u001b[32mAGETOR_", "QA_\u001b[0m42\r\n"], "AGETOR_QA_42")).toBe(true);
    expect(terminalOutputHas(["echo AGETOR_QA_$((40+2))\r\n"], "AGETOR_QA_42")).toBe(false);
  });
});

describe("build guards", () => {
  test("a config that notarizes every build blocks a QA canary, with or without credentials", () => {
    const cfg = "mac: { codesign: true, notarize: true }";
    expect(notarizeBlocksBuild(cfg, {})).toContain("exits 1 without Apple credentials");
    expect(notarizeBlocksBuild(cfg, { ELECTROBUN_APPLEID: "a", ELECTROBUN_APPLEIDPASS: "b", ELECTROBUN_TEAMID: "c" })).toContain("must never notarise");
    expect(notarizeBlocksBuild(cfg, { ELECTROBUN_APPLEAPIISSUER: "a", ELECTROBUN_APPLEAPIKEY: "b", ELECTROBUN_APPLEAPIKEYPATH: "c" })).toContain("must never notarise");
    expect(notarizeBlocksBuild("mac: { notarize: isStable }", {})).toBeNull();
  });

  test("the build environment drops every signing, notarising and publishing credential and points updates at the local server", () => {
    const e = buildEnv(
      {
        PATH: "/bin",
        ELECTROBUN_DEVELOPER_ID: "Developer ID Application: Me (T)",
        ELECTROBUN_APPLEID: "x",
        ELECTROBUN_APPLEIDPASS: "y",
        ELECTROBUN_APPLEAPIKEY: "z",
        ELECTROBUN_TEAMID: "t",
        GITHUB_TOKEN: "g",
        GH_TOKEN: "g",
        AGETOR_KEYHELPER_PROFILE: "p",
        AGETOR_UPDATE_BASE_URL: "https://elsewhere",
        UNSET: undefined,
      },
      4401,
    );
    expect(e.PATH).toBe("/bin");
    expect(e.ELECTROBUN_DEVELOPER_ID).toBe("Developer ID Application: Me (T)");
    expect(e.AGETOR_UPDATE_BASE_URL).toBe("http://127.0.0.1:4401");
    for (const k of ["ELECTROBUN_APPLEID", "ELECTROBUN_APPLEIDPASS", "ELECTROBUN_APPLEAPIKEY", "ELECTROBUN_TEAMID", "GITHUB_TOKEN", "GH_TOKEN", "AGETOR_KEYHELPER_PROFILE", "UNSET"]) {
      expect(k in e).toBe(false);
    }
  });

  test("the signing identity is the first Developer ID Application, never an installer or development identity", () => {
    const out = [
      '  1) AAAA "Apple Development: me (X)"',
      '  2) BBBB "Developer ID Installer: Me (T)"',
      '  3) CCCC "Developer ID Application: Me (T)"',
      '  4) DDDD "Developer ID Application: Other (U)"',
      "     4 valid identities found",
    ].join("\n");
    expect(pickSigningIdentity(out)).toBe("Developer ID Application: Me (T)");
    expect(pickSigningIdentity("     0 valid identities found")).toBeNull();
  });
});

describe("variantsFor", () => {
  const base = { target: "packaged" as const, background: "both" as const, quit: "both" as const };

  test("K6 is background on/off times quit/force on a packaged app", () => {
    const labels = variantsFor("k6", base, "darwin").map((v) => v.label);
    expect(labels).toEqual(["bg-off-quit", "bg-off-force", "bg-on-quit", "bg-on-force"]);
  });

  test("K6 narrows by option, and the source target has no background mode unless asked for (then it is skipped, not ignored)", () => {
    expect(variantsFor("k6", { ...base, background: "on", quit: "force" }, "darwin").map((v) => v.label)).toEqual(["bg-on-force"]);
    expect(variantsFor("k6", { ...base, target: "source" }, "darwin").map((v) => v.label)).toEqual(["bg-off-quit", "bg-off-force"]);
    expect(variantsFor("k6", { ...base, target: "source", background: "on" }, "darwin").every((v) => v.background)).toBe(true);
  });

  test("K7 always has background mode, K8 is a handoff on the source target, K9 follows the platform", () => {
    expect(variantsFor("k7", base, "darwin")).toEqual([{ label: "bg-on", background: true }]);
    expect(variantsFor("k8", { ...base, target: "source" }, "darwin")).toEqual([{ label: "emulated-handoff", background: false }]);
    expect(variantsFor("k8", base, "darwin")[0]!.background).toBe(true);
    expect(variantsFor("k9", base, "darwin")[0]!.background).toBe(false);
    expect(variantsFor("k9", base, "win32")[0]!.background).toBe(true);
    expect(variantsFor("k9", { ...base, background: "off" }, "win32")[0]!.background).toBe(false);
  });

  test("K12 and the terminal tab are one variant each", () => {
    expect(variantsFor("k12", base, "darwin")).toHaveLength(1);
    expect(variantsFor("terminal", base, "win32")).toHaveLength(1);
  });

  test("the canary login item label is the canary's, not the stable one's", () => {
    expect(LOGIN_ITEM_LABELS.canary).toBe("sh.alamops.agetor.canary.daemon");
    expect(LOGIN_ITEM_LABELS.canary).not.toBe(LOGIN_ITEM_LABELS.stable);
  });
});

describe("killRecorded on a real process this test started", () => {
  // Each process-table lookup on Windows is a PowerShell CIM query (about a second on a hosted runner): the default 5 s is too short,
  // and a timed-out test has its child killed by bun, which the next lookup then reads as "not that process".
  test("it ends the process only with its recorded start time, and never on the pid alone", async () => {
    const { killRecorded, readStartOf, pidAlive } = await import("./packaged-host-harness.ts");
    const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "ignore", "ignore"] });
    try {
      const start = await readStartOf(child.pid);
      expect(start).not.toBeNull();
      expect(await killRecorded({ pid: child.pid, start: null })).toBe(false);
      expect(await killRecorded({ pid: child.pid, start: "" })).toBe(false);
      expect(await killRecorded({ pid: child.pid, start: `${start}-reused` })).toBe(false);
      expect(pidAlive(child.pid)).toBe(true);
      expect(await killRecorded({ pid: child.pid, start })).toBe(true);
      await child.exited;
      expect(pidAlive(child.pid)).toBe(false);
    } finally {
      child.kill("SIGKILL");
    }
  }, 60_000);
});

describe("main", () => {
  test("--help prints the usage and exits 0; a bad option exits 2; a dry run with nothing to run against exits 3", async () => {
    const { main } = await import("./packaged-host.ts");
    const lines: string[] = [];
    const out = console.log;
    const errOut = console.error;
    console.log = (...a: unknown[]) => void lines.push(a.join(" "));
    console.error = (...a: unknown[]) => void lines.push(a.join(" "));
    try {
      expect(await main(["--help"])).toBe(EXIT.PASS);
      expect(lines.join("\n")).toContain("exit codes:");
      expect(await main(["k6", "--wat"])).toBe(EXIT.USAGE);
      lines.length = 0;
      expect(await main(["k7", "--dry-run", "--target", "source"])).toBe(EXIT.SKIPPED);
      expect(lines.some((l) => l.startsWith("SKIPPED: k7"))).toBe(true);
      lines.length = 0;
      if (process.platform !== "win32") {
        expect(await main(["k12", "--dry-run", "--target", "source"])).toBe(EXIT.PASS);
        expect(lines.some((l) => l.startsWith("WOULD RUN: k12"))).toBe(true);
      }
    } finally {
      console.log = out;
      console.error = errOut;
    }
  });
});
