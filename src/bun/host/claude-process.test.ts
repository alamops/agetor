// The process side of `claude-sdk` mode (docs/plans/agent-host-claude-sdk.md §3.6, F30): the host starts
// `claude` itself, with exactly `launch.env`, records its identity, and keeps the last 40 stderr lines.
// POSIX-only: the fake `claude` is a script.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { snapshotTestEnv, rmTestRoot } from "../test-data-dir.ts";

const ROOT = mkdtempSync(path.join(tmpdir(), "cproc-"));
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR", "CPROC_HOST_ONLY"]);
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");
// a variable that exists only in this (the host's) process: the agent must never see it
process.env.CPROC_HOST_ONLY = "host-secret";

const { claudeAgentEnv, createClaudeProcess } = await import("./claude-process.ts");
const { openHostLog } = await import("./log.ts");
const { makeLaunch } = await import("./host-test-util.ts");
const { readProcIdRetry } = await import("./process-tree.ts");
const { getDisclaimSwitch, setDisclaimSwitch } = await import("../disclaim.ts");

afterAll(() => {
  rmTestRoot(ROOT, path.join(ROOT, "data"));
  restoreEnv();
});

const priorSwitch = getDisclaimSwitch();
const priorBin = process.env.AGETOR_DISCLAIM_BIN;
afterEach(() => {
  setDisclaimSwitch(priorSwitch);
  if (priorBin === undefined) delete process.env.AGETOR_DISCLAIM_BIN;
  else process.env.AGETOR_DISCLAIM_BIN = priorBin;
});

const t = test.skipIf(AGETOR_WINDOWS_SKIP);

/** A script standing in for `claude`: modes are its first argument. */
const FAKE = path.join(ROOT, "fake-claude.ts");
writeFileSync(
  FAKE,
  `import { writeFileSync } from "node:fs";
const [mode, arg] = process.argv.slice(2);
if (mode === "env") { writeFileSync(arg, JSON.stringify({ env: process.env, pid: process.pid })); process.stdout.write("hello\\n"); process.stdin.resume(); process.stdin.on("end", () => process.exit(0)); }
if (mode === "stderr") { for (let i = 1; i <= Number(arg); i++) process.stderr.write("stderr line " + i + "\\n"); }
if (mode === "echo") { process.stdin.on("data", (d) => process.stdout.write(String(d).toUpperCase())); process.stdin.on("end", () => process.exit(3)); }
if (mode === "hang") { process.stdout.write("up\\n"); setInterval(() => {}, 1000); }
if (mode === "exit") process.exit(Number(arg));
`,
);

let n = 0;
function setup(over: Parameters<typeof makeLaunch>[1] = {}, identify?: (pid: number) => Promise<never>) {
  const logPath = path.join(ROOT, `p${(n += 1)}.log`);
  const log = openHostLog(logPath);
  const launch = makeLaunch("0123456789ab", { mode: "claude-sdk", ...over });
  const proc = createClaudeProcess({ launch, log, config: { pipeDrainMs: 300, termWaitMs: 300, unverifiedWaitMs: 2000 }, ...(identify ? { identify } : {}) });
  const recs = () => readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
  return { log, launch, proc, recs, ac: new AbortController() };
}
const opts = (ac: AbortController, args: string[], env: Record<string, string | undefined> = { PATH: process.env.PATH }) => ({
  command: process.execPath,
  args: [FAKE, ...args],
  cwd: ROOT,
  env,
  signal: ac.signal,
});

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  let out = "";
  for await (const c of stream) out += String(c);
  return out;
}

describe("claudeAgentEnv", () => {
  test("launch.env minus unsetEnv, plus only the session-state switch; never the host's own environment or an entrypoint", () => {
    const launch = makeLaunch("0123456789ab", {
      env: { PATH: "/bin", CLAUDE_CONFIG_DIR: "/x", CLAUDE_CODE_EFFORT_LEVEL: "high", KEEP: "1" },
      claude: { v: 1 } as never,
    });
    launch.claude = { unsetEnv: ["CLAUDE_CONFIG_DIR", "CLAUDE_CODE_EFFORT_LEVEL"] } as never;
    expect(claudeAgentEnv(launch)).toEqual({ PATH: "/bin", KEEP: "1", CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1", CLAUDE_CODE_ARTIFACT: "1" });
  });
});

describe("claudeAgentEnv and the Artifacts tools", () => {
  test("CLAUDE_CODE_ARTIFACT=1 is set, so the SDK session has the Artifacts tools the terminal has", () => {
    const launch = makeLaunch("0123456789ab", { env: { PATH: "/bin" } });
    launch.claude = { unsetEnv: [] } as never;
    expect(claudeAgentEnv(launch).CLAUDE_CODE_ARTIFACT).toBe("1");
  });

  test("a value the user's environment gives is kept, an explicit 0 included; a blank one is replaced", () => {
    for (const [given, want] of [["0", "0"], ["1", "1"], ["", "1"], ["  ", "1"]] as const) {
      const launch = makeLaunch("0123456789ab", { env: { PATH: "/bin", CLAUDE_CODE_ARTIFACT: given } });
      launch.claude = { unsetEnv: [] } as never;
      expect(claudeAgentEnv(launch).CLAUDE_CODE_ARTIFACT).toBe(want);
    }
  });
});

describe("claudeAgentEnv and the entrypoint", () => {
  test("an inherited CLAUDE_CODE_ENTRYPOINT is dropped, even when unsetEnv does not list it", () => {
    const launch = makeLaunch("0123456789ab", { env: { PATH: "/bin", CLAUDE_CODE_ENTRYPOINT: "cli" } });
    launch.claude = { unsetEnv: [] } as never;
    expect(claudeAgentEnv(launch)).not.toHaveProperty("CLAUDE_CODE_ENTRYPOINT");
    expect(claudeAgentEnv(launch).PATH).toBe("/bin");
  });
});

describe("the spawn hook", () => {
  t("starts claude with exactly the options' env (unsetEnv applied), not the host's; `starting` precedes `launched {agent}` with the real pid", async () => {
    const { launch, proc, recs, ac } = setup();
    launch.claude = { unsetEnv: ["DROP_ME"] } as never;
    const out = path.join(ROOT, "env.json");
    const child = proc.spawn(opts(ac, ["env", out], { PATH: process.env.PATH, KEEP: "1", DROP_ME: "x", SKIPPED: undefined }));
    const stdout = readAll(child.stdout);
    // The fake stays until its stdin closes, as claude does: its identity is read while it runs (an agent that has exited
    // reads as `<defunct>`, which is what a loaded CI machine saw when the fake left at once).
    const until = Date.now() + 10_000;
    while (!recs().some((r) => r.k === "launched") && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    child.stdin.end();
    expect(await stdout).toBe("hello\n");
    await proc.exited;
    const seen = JSON.parse(readFileSync(out, "utf8")) as { env: Record<string, string>; pid: number };
    expect(seen.env.KEEP).toBe("1");
    expect(seen.env.DROP_ME).toBeUndefined();
    expect(seen.env.SKIPPED).toBeUndefined();
    expect(seen.env.CPROC_HOST_ONLY).toBeUndefined();
    expect(seen.env.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
    const kinds = recs().map((r) => r.k);
    expect(kinds.indexOf("starting")).toBeGreaterThanOrEqual(0);
    expect(kinds.indexOf("starting")).toBeLessThan(kinds.indexOf("launched"));
    const launched = recs().find((r) => r.k === "launched") as { agent: { pid: number; start: string; cmd: string } };
    expect(launched.agent.pid).toBe(seen.pid);
    expect(launched.agent.start).not.toBe("");
    expect(launched.agent.cmd).toContain("fake-claude.ts");
    // The pid is in the log the moment claude is spawned, before the identity is read: a host killed in that window names it.
    expect(kinds.indexOf("starting")).toBeLessThan(kinds.indexOf("spawned"));
    expect(kinds.indexOf("spawned")).toBeLessThan(kinds.indexOf("launched"));
    const spawned = recs().find((r) => r.k === "spawned") as { pid: number; cmd: string };
    expect(spawned.pid).toBe(seen.pid);
    expect(spawned.cmd).toContain("fake-claude.ts");
  });

  t("`spawned` is in the log even when the identity read is still going: a host killed then names the agent", async () => {
    const { launch, proc, recs, ac } = setup({}, () => new Promise<never>(() => {})); // an identity read that never answers
    launch.claude = {} as never;
    proc.spawn(opts(ac, ["hello"], { PATH: process.env.PATH }));
    await new Promise((r) => setTimeout(r, 50));
    const kinds = recs().map((r) => r.k);
    expect(kinds).toEqual(["starting", "spawned"]); // no `launched` yet
    const pid = (recs().find((r) => r.k === "spawned") as { pid: number }).pid;
    expect(pid).toBeGreaterThan(1);
    ac.abort();
    try {
      process.kill(pid, "SIGKILL"); // the agent this test started, by the pid it recorded
    } catch {
      /* already gone */
    }
  });

  t("`launched` is written before anything the agent said reaches the reader", async () => {
    // the identity lookup is made slow, so the shell's output is certainly there first
    const { log, proc, ac } = setup({}, async (pid) => {
      await new Promise((r) => setTimeout(r, 250));
      return (await readProcIdRetry(pid)) as never;
    });
    let launchedAt = -1;
    let firstDataAt = -1;
    let tick = 0;
    log.onAppend((rec) => {
      if (rec.k === "launched") launchedAt = (tick += 1);
    });
    // a shell prints at once, long before the identity lookup (a `ps`) can finish
    const child = proc.spawn({ ...opts(ac, []), command: "/bin/sh", args: ["-c", "echo hello; sleep 0.3"] });
    child.stdout.on("data", () => {
      if (firstDataAt < 0) firstDataAt = (tick += 1);
    });
    await readAll(child.stdout);
    await proc.exited;
    expect(launchedAt).toBeGreaterThan(0);
    expect(firstDataAt).toBeGreaterThan(launchedAt);
  });

  t("keeps the last 40 stderr lines, whatever was written before", async () => {
    const { proc, ac } = setup();
    const child = proc.spawn(opts(ac, ["stderr", "75"]));
    await readAll(child.stdout);
    await proc.exited;
    const tail = proc.stderrTail();
    expect(tail).toHaveLength(40);
    expect(tail[0]).toBe("stderr line 36");
    expect(tail[39]).toBe("stderr line 75");
  });

  t("the exit event carries the true code, and `exited` resolves with it after stderr drained", async () => {
    const { proc, ac } = setup();
    const child = proc.spawn(opts(ac, ["exit", "7"]));
    const code = await new Promise<number | null>((r) => child.on("exit", (c) => r(c)));
    expect(code).toBe(7);
    expect(await proc.exited).toEqual({ code: 7, signal: null });
    expect(proc.hasExited()).toBe(true);
  });

  t("stdin reaches claude and its stdout reaches the SDK; closing stdin ends it", async () => {
    const { proc, ac } = setup();
    const child = proc.spawn(opts(ac, ["echo"]));
    child.stdin.write("ping\n");
    const got = new Promise<string>((r) =>
      child.stdout.once("data", (d) => r(String(d))),
    );
    expect(await got).toBe("PING\n");
    child.stdin.end();
    expect((await proc.exited)?.code).toBe(3);
  });

  t("the SDK's abort signal ends claude", async () => {
    const { proc, ac } = setup();
    const child = proc.spawn(opts(ac, ["hang"]));
    await new Promise((r) => child.stdout.once("data", r));
    ac.abort();
    const exit = await proc.exited;
    expect(exit?.signal ?? exit?.code).toBeTruthy();
  });

  t("endNow ends a claude that ignores stdin, and waits for the exit", async () => {
    const { proc, ac } = setup();
    const child = proc.spawn(opts(ac, ["hang"]));
    await new Promise((r) => child.stdout.once("data", r));
    await proc.endNow();
    expect(proc.hasExited()).toBe(true);
    expect((await proc.exited)?.signal).toBe("SIGTERM");
  });

  t("a binary that does not exist: a `fail` record, the error is rethrown, `exited` is null", async () => {
    const { proc, recs, ac } = setup();
    expect(() => proc.spawn({ ...opts(ac, []), command: path.join(ROOT, "no-such-claude") })).toThrow();
    expect(await proc.exited).toBeNull();
    expect(proc.failed()).toBe(true);
    const fail = recs().find((r) => r.k === "fail") as { message: string };
    expect(fail.message).toMatch(/could not start the agent/);
  });

  t("claude is started once, and only once", async () => {
    const { proc, ac } = setup();
    const child = proc.spawn(opts(ac, ["exit", "0"]));
    expect(() => proc.spawn(opts(ac, ["exit", "0"]))).toThrow(/already started/);
    await readAll(child.stdout);
    await proc.exited;
  });

  t("abandon resolves `exited` with null when the SDK never spawned", async () => {
    const { proc } = setup();
    proc.abandon();
    expect(await proc.exited).toBeNull();
  });

  t("the disclaim helper runs claude when the launch asks for it (macOS), and a missing one refuses the start", async () => {
    if (process.platform !== "darwin") return;
    const helper = path.join(ROOT, "fake-disclaim.sh");
    writeFileSync(helper, '#!/bin/sh\necho "disclaimed:$#" > "$DISCLAIM_MARK"\nexec "$@"\n', { mode: 0o700 });
    const mark = path.join(ROOT, "disclaim.mark");
    const a = setup({ disclaim: { on: true, bin: helper } });
    const child = a.proc.spawn(opts(a.ac, ["exit", "0"], { PATH: process.env.PATH, DISCLAIM_MARK: mark }));
    await readAll(child.stdout);
    await a.proc.exited;
    expect(readFileSync(mark, "utf8")).toMatch(/^disclaimed:/);

    const b = setup({ disclaim: { on: true, bin: path.join(ROOT, "nope") } });
    expect(() => b.proc.spawn(opts(b.ac, ["exit", "0"]))).toThrow(/disclaim helper/);
    expect(b.recs().find((r) => r.k === "fail")).toBeTruthy();
    expect(b.recs().some((r) => r.k === "starting")).toBe(false);
  });
});
