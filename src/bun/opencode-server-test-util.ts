import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  lstatSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { rmTestRoot, snapshotTestEnv } from "./test-data-dir.ts";


const BUN = process.execPath;

/**
 * `p` rejects with an Error whose message matches. Use this, never `expect(p).rejects`, in this suite: Bun 1.3.10 implements
 * `.rejects` and `.resolves` by running the event loop from inside the matcher call, and after host probes (`Bun.connect`) made
 * in that nested loop the runtime segfaulted at the next connect (review B3d; pinned by `opencode-server.test.ts`).
 */
async function expectRejects(p: Promise<unknown>, message: RegExp): Promise<void> {
  const outcome: unknown = await p.then(
    () => "resolved",
    (e: unknown) => e,
  );
  expect(outcome).toBeInstanceOf(Error);
  expect((outcome as Error).message).toMatch(message);
}

// A stand-in `opencode`: records argv and each launch, and on `serve` execs a
// tiny Bun HTTP server that checks Basic auth on /api/info and prints the
// listening line. STUB_MODE picks a failure variant. Never the real binary.
const STUB_SERVER = `
const pw = process.env.OPENCODE_PASSWORD ?? "";
const dir = process.env.STUB_DIR ?? "";
const mode = process.env.STUB_MODE ?? "";
const fs = require("node:fs");
fs.writeFileSync(dir + "/pw", pw);
fs.writeFileSync(dir + "/autoupdate", process.env.OPENCODE_DISABLE_AUTOUPDATE ?? "");
fs.writeFileSync(dir + "/extra", process.env.STUB_EXTRA ?? "");
fs.writeFileSync(dir + "/pid", String(process.pid));
if (mode === "exit") { console.log("boom: cannot open database"); process.exit(1); }
if (mode === "leak") {
  console.log("server password " + pw);
  console.log("OPENCODE_PASSWORD=" + pw);
  console.log(pw);
  process.exit(1);
}
// Prints the password the ways a careless server might, then serves as usual.
if (mode === "echo") {
  console.log("server password " + pw);
  console.log("OPENCODE_PASSWORD=" + pw);
  console.log("Authorization: Basic " + btoa("opencode:" + pw));
}
// Ignores the SIGTERM a stop sends: only SIGKILL ends it.
if (mode === "stubborn") { process.on("SIGHUP", () => {}); process.on("SIGTERM", () => {}); }
// Never outlive the test process: if it dies without reaping this stub, exit.
const parent = process.ppid;
setInterval(() => {
  try { process.kill(parent, 0); } catch (e) { if (e && e.code === "ESRCH") process.exit(0); }
}, 1000);
if (mode === "silent") { setInterval(() => {}, 1000); }
else {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      if (fs.existsSync(dir + "/slow")) {
        // A barrier for tests: the manager is inside this (slow) request now.
        fs.writeFileSync(dir + "/probed", u.pathname);
        await Bun.sleep(Number(fs.readFileSync(dir + "/slow", "utf8")));
      }
      if (fs.existsSync(dir + "/unauth")) return new Response("no", { status: 401 });
      if (req.headers.get("authorization") !== "Basic " + btoa("opencode:" + pw)) return new Response("no", { status: 401 });
      if (u.pathname === "/api/session/active") {
        if (fs.existsSync(dir + "/active-fail")) return Response.json({ _tag: "InternalError", message: "boom" }, { status: 500 });
        return Response.json({ data: fs.existsSync(dir + "/active") ? { ses_busy: { type: "running" } } : {} });
      }
      if (u.pathname !== "/api/info") return new Response("not found", { status: 404 });
      return Response.json({ version: "2.1.3-stub", pid: process.pid });
    },
  });
  console.log("opencode server listening on http://127.0.0.1:" + server.port);
}
`;

function writeStub(dir: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "stub-server.ts"), STUB_SERVER);
  const bin = path.join(dir, "opencode");
  writeFileSync(
    bin,
    `#!/bin/sh
echo "$@" >> "${dir}/argv.log"
echo launch >> "${dir}/launches"
if [ "$1" = "serve" ]; then exec "${BUN}" "${dir}/stub-server.ts"; fi
exit 0
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

/**
 * The suite's parts. The `host` run takes minutes, more than one CI unit may (`--unit-timeout-ms`), so each part has its
 * own entry file: `lifecycle` (start, reuse, stop, quit) is `opencode-server.test.ts`, `adopt` (health, adoption, state
 * files) is `opencode-server-adopt.test.ts`, `restart` (changed settings, a core restart, an earlier build's server, an
 * unconfirmed stop, the server directory) is `opencode-server-restart.test.ts`. A new test goes in one of them.
 */
export const OPENCODE_SUITE_PARTS = ["lifecycle", "adopt", "restart"] as const;
export type OpencodeSuitePart = (typeof OPENCODE_SUITE_PARTS)[number];

/**
 * The OpenCode server manager's suite, run once per place a server lives: the `direct` test seam (a child of this
 * core) and `host` (an agent host in `server` mode, which is what every real run uses). `parts` picks what this file
 * runs: every part unless it says otherwise.
 */
export async function setupOpencodeServerSuite(host: "direct" | "host", parts: readonly OpencodeSuitePart[] = OPENCODE_SUITE_PARTS) {
  // Every pin is put back in afterAll: `bun test` shares one process (CLAUDE.md), and a leaked HOME or data dir
  // would make the next file read this file's empty one. They are set before anything below is imported.
  const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);
  const ROOT = mkdtempSync(path.join(tmpdir(), `agetor-opencode-server-${host}-`));
  process.env.HOME = path.join(ROOT, "home");
  process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
  process.env.CODEX_HOME = path.join(ROOT, "codex");
  process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");
  mkdirSync(process.env.HOME, { recursive: true });
  const DATA_DIR = process.env.AGETOR_DATA_DIR;
  // A server on a host takes a second or two to start and as long to stop; several tests start more than one.
  setDefaultTimeout(30_000);

  const mod = await import("./opencode-server.ts");
  // The data dir the code under test really uses: frozen at the FIRST import of db-path.ts in the process, which in
  // a batched `bun test` may be another file's dir, not this file's AGETOR_DATA_DIR.
  const { dataDir: liveDataDir } = await import("./db-path.ts");
  const { readLogFrom } = await import("./host/client.ts");
  const { hostLiveness, readHostState, stopHost } = await import("./host/registry.ts");
  const { hostPaths } = await import("./host/paths.ts");
  const {
    ensureOpencodeServer,
    adoptOpencodeServers,
    getOpencodeServer,
    noteOpencodeActivity,
    noteOpencodeServerLost,
    classifyOpencodeServer,
    opencodeIdleSweep,
    stopOpencodeServer,
    stopAllOpencodeServers,
    stopIdleOpencodeServersSync,
    isOpencodeServerHostState,
    stateFileModeOk,
    OPENCODE_SERVER_IDLE_MS,
    __forTest,
  } = mod;
  const checkOpencodeServerHealth = __forTest.checkHealth;
  type Handle = Awaited<ReturnType<typeof ensureOpencodeServer>>;

  const STUB_ROOT = path.join(ROOT, "stub");
  mkdirSync(STUB_ROOT, { recursive: true });

  const savedEnv: Record<string, string | undefined> = {};
  function setEnv(k: string, v: string | undefined): void {
    if (!(k in savedEnv)) savedEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }

  // The host this core starts inherits this environment: short timers so a stopped or released server leaves
  // fast, and a short socket folder (a unix socket path is limited to about a hundred bytes).
  beforeAll(() => {
    setEnv("AGETOR_HOST_STATE_CHECK_MS", "300");
    setEnv("AGETOR_HOST_TERM_WAIT_MS", "300");
    setEnv("AGETOR_HOST_PIPE_DRAIN_MS", "500");
    setEnv("AGETOR_HOST_EXIT_FLUSH_MS", "500");
    setEnv("AGETOR_HOST_TMP_BASE", ROOT);
    setEnv("AGETOR_DISCLAIM_BIN", undefined);
  });

  /** Every server host of the harness ids a test used, ended (a failed expect must not leak one). */
  const harnessIdsUsed = new Set<string>();
  async function endServerHosts(harnessIds: Iterable<string>): Promise<void> {
    for (const id of harnessIds) {
      for (const hid of await __forTest.findServerHosts(id)) await stopHost(liveDataDir, hid, { force: true }).catch(() => {});
    }
  }

  afterAll(async () => {
    try {
      await endServerHosts(harnessIdsUsed);
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      restoreEnv();
      rmTestRoot(ROOT, DATA_DIR);
    }
  });

  function pidOf(h: Handle): Promise<number> {
    return fetch(`${h.url}/api/info`, { headers: { Authorization: `Basic ${btoa(`opencode:${h.password}`)}` } })
      .then((r) => r.json())
      .then((b) => (b as { pid: number }).pid);
  }

  async function waitFor(cond: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (await cond()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("waitFor timed out");
  }

  function modeOf(p: string): number {
    return statSync(p).mode & 0o777;
  }

  /** What the server wrote to stdout and stderr: its host's log, or the private log of the `direct` test host. */
  function serverOutput(h: Handle): string {
    if (h.hostId) {
      return readLogFrom(liveDataDir, h.hostId)
        .records.filter((r) => r.k === "out" || r.k === "err")
        .map((r) => (r as { line: string }).line)
        .join("\n");
    }
    return readFileSync(__forTest.logPath(h.harnessId), "utf8");
  }

  /** Every file of this host in the hosts folder, by extension. */
  const hostFiles = (hostId: string): string[] => readdirSync(path.join(liveDataDir, "hosts")).filter((n) => n.startsWith(`${hostId}.`));
  /** The host files that hold text (the socket is not one). */
  const hostTextFiles = (hostId: string): string[] => hostFiles(hostId).filter((n) => !n.endsWith(".sock"));

function suite(host: "direct" | "host", skip: boolean): void {
  const d = skip ? describe.skip : describe;
  const runs = (part: OpencodeSuitePart): boolean => parts.includes(part);
  d(`opencode server manager (${host} host)`, () => {
    const stubDir = path.join(STUB_ROOT, host);
    const bin = writeStub(stubDir);
    const ids = new Set<string>();
    const newId = (): string => {
      const id = `t-${host}-${randomUUID().slice(0, 8)}`;
      ids.add(id);
      harnessIdsUsed.add(id);
      return id;
    };
    const spec = (id: string, env: Record<string, string> = {}) => ({
      harnessId: id,
      bin,
      env: { STUB_DIR: stubDir, ...env },
      cwd: STUB_ROOT,
    });
    const launches = (): number => (existsSync(path.join(stubDir, "launches")) ? readFileSync(path.join(stubDir, "launches"), "utf8").split("\n").filter(Boolean).length : 0);

    beforeAll(() => {
      setEnv("AGETOR_OPENCODE_SERVER_HOST", host === "direct" ? "direct" : undefined);
    });
    // Every test gets its own server directory, so none depends on (or can see)
    // another's state files.
    const MARKERS = ["slow", "unauth", "probed", "active", "active-fail"];
    beforeEach(() => {
      __forTest.setServerDir(mkdtempSync(path.join(STUB_ROOT, `${host}-dir-`)));
      for (const m of MARKERS) rmSync(path.join(stubDir, m), { force: true });
    });
    afterEach(async () => {
      try {
        for (const id of ids) await stopOpencodeServer(id);
      } finally {
        // Reap whatever a failed expect left behind: direct children by
        // pid, server hosts through the registry.
        __forTest.reapDirect();
        await endServerHosts(ids);
        ids.clear();
        __forTest.forget();
        __forTest.restoreDefaults();
        for (const m of MARKERS) rmSync(path.join(stubDir, m), { force: true });
        writeFileSync(path.join(stubDir, "launches"), "");
      }
    }, 60_000);

    const slowOn = (ms: number): void => writeFileSync(path.join(stubDir, "slow"), String(ms));
    const slowOff = (): void => rmSync(path.join(stubDir, "slow"), { force: true });
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    /** After its server was killed, wait until the server's host has left too. A host whose agent died exits on its
     *  own; a stop sent while it is still on its way out goes unanswered, which is never a confirmed stop, so a test
     *  that replaces the server at that moment would race the host's exit. */
    const hostLeft = async (h: { hostId?: string | null }): Promise<void> => {
      if (host !== "host" || !h.hostId) return;
      const st = readHostState(liveDataDir, h.hostId);
      if (st.kind === "ok") await waitFor(() => !alive(st.state.host.pid), 10_000);
    };

    if (runs("lifecycle")) {
      test("the tag of a server host is scoped to this instance's server directory", () => {
        const id = "opencode";
        const here = __forTest.dirTag();
        expect(here).toMatch(/^[0-9a-f]{8}$/);
        expect(__forTest.sessionNameFor(id)).toBe(`agetor-ocsrv-${here}-opencode`); // the name an earlier Agetor's tmux session had
        const prev = __forTest.serverDir();
        const other = mkdtempSync(path.join(STUB_ROOT, "other-dir-"));
        try {
          __forTest.setServerDir(other);
          expect(__forTest.dirTag()).not.toBe(here);
          expect(__forTest.sessionNameFor(id)).not.toBe(`agetor-ocsrv-${here}-opencode`);
        } finally {
          __forTest.setServerDir(prev);
        }
        expect(__forTest.dirTag()).toBe(here);
      });

      test("starts a server, health-checks it, and keeps state private", async () => {
        const id = newId();
        const h = await ensureOpencodeServer(spec(id));
        expect(h.harnessId).toBe(id);
        expect(h.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
        expect(h.version).toBe("2.1.3-stub");
        expect(h.tmuxSession).toBeNull();
        if (host === "host") expect(h.hostId).toMatch(/^[0-9a-f]{12}$/);
        else expect(h.hostId).toBeUndefined();
        expect(Buffer.from(h.password, "base64url").length).toBe(32);
        expect(getOpencodeServer(id)).toBe(h);
        expect(await checkOpencodeServerHealth(h)).toBe(true);
        expect(await checkOpencodeServerHealth({ ...h, password: "wrong" })).toBe(false);

        const state = __forTest.statePath(id);
        expect(modeOf(state)).toBe(0o600);
        expect(modeOf(__forTest.serverDir())).toBe(0o700);
        const saved = JSON.parse(readFileSync(state, "utf8"));
        expect(saved).toMatchObject({ harnessId: id, url: h.url, password: h.password, tmuxSession: null });
        if (host === "host") {
          // The host is the one in the state file, and it really is a server host of this instance.
          expect(saved).toMatchObject({ viaHost: true, hostId: h.hostId });
          const st = readHostState(liveDataDir, h.hostId!);
          expect(st.kind).toBe("ok");
          if (st.kind === "ok") {
            expect(st.state.mode).toBe("server");
            expect(st.state.driver).toMatchObject({ kind: "opencode-server", harnessId: id, dir: __forTest.dirTag() });
            expect(isOpencodeServerHostState(st.state)).toBe(true);
          }
          expect(await __forTest.findServerHosts(id)).toEqual([h.hostId!]);
          expect((await hostLiveness(liveDataDir, h.hostId!)).kind).toBe("alive");
          expect(existsSync(hostPaths(liveDataDir, h.hostId!).launch)).toBe(false); // read and deleted by the host
        } else {
          expect(modeOf(__forTest.logPath(id))).toBe(0o600);
        }
        expect(existsSync(__forTest.envPath(id))).toBe(false); // consumed (or never written)

        // The server got the spec env, the agetor password and the autoupdate default.
        expect(readFileSync(path.join(stubDir, "pw"), "utf8")).toBe(h.password);
        expect(readFileSync(path.join(stubDir, "autoupdate"), "utf8")).toBe("1");
      });

      test("a spec value wins over the autoupdate default", async () => {
        const id = newId();
        await ensureOpencodeServer(spec(id, { OPENCODE_DISABLE_AUTOUPDATE: "0", STUB_EXTRA: "it's \"quoted\" $HOME" }));
        expect(readFileSync(path.join(stubDir, "autoupdate"), "utf8")).toBe("0");
        expect(readFileSync(path.join(stubDir, "extra"), "utf8")).toBe("it's \"quoted\" $HOME");
      });

      test("the password never reaches argv, the log or the state of another file", async () => {
        const id = newId();
        const h = await ensureOpencodeServer(spec(id));
        const argv = readFileSync(path.join(stubDir, "argv.log"), "utf8");
        expect(argv).toContain("serve --hostname 127.0.0.1 --port 0");
        expect(argv).not.toContain(h.password);
        const log = serverOutput(h);
        expect(log).toContain("opencode server listening on http://127.0.0.1:");
        expect(log).not.toContain(h.password);
        // No live process carries it in its argv (the host's own included).
        const ps = Bun.spawnSync(["ps", "-axww", "-o", "args="]).stdout.toString();
        expect(ps.length).toBeGreaterThan(0);
        expect(ps).not.toContain(h.password);
        const files = readdirSync(__forTest.serverDir()).filter((n) => n.startsWith(id));
        for (const f of files) {
          if (f === `${id}.json`) continue;
          expect(readFileSync(path.join(__forTest.serverDir(), f), "utf8")).not.toContain(h.password);
        }
        if (host === "host") {
          // Nothing of the host's own files (state, log, a stray launch file) holds it either.
          for (const f of hostTextFiles(h.hostId!)) expect(readFileSync(path.join(liveDataDir, "hosts", f), "utf8")).not.toContain(h.password);
        }
      });

      test.skipIf(host !== "host")("a server that echoes its password never puts it in the host log", async () => {
        const id = newId();
        const h = await ensureOpencodeServer(spec(id, { STUB_MODE: "echo" }));
        const pw = readFileSync(path.join(stubDir, "pw"), "utf8");
        expect(pw).toBe(h.password);
        await waitFor(() => serverOutput(h).includes("[redacted]"));
        const out = serverOutput(h);
        expect(out).not.toContain(pw);
        expect(out).not.toContain(btoa(`opencode:${pw}`));
        for (const f of hostTextFiles(h.hostId!)) expect(readFileSync(path.join(liveDataDir, "hosts", f), "utf8")).not.toContain(pw);
      });


      test("concurrent ensure calls share one launch", async () => {
        const id = newId();
        const results = await Promise.all(Array.from({ length: 6 }, () => ensureOpencodeServer(spec(id))));
        expect(results).toHaveLength(6);
        for (const r of results) expect(r).toBe(results[0]!);
        expect(launches()).toBe(1);
      });

      test("a healthy server is reused, even with the health cache off", async () => {
        __forTest.setHealthCacheMs(0);
        const id = newId();
        const a = await ensureOpencodeServer(spec(id));
        const b = await ensureOpencodeServer(spec(id));
        expect(b).toBe(a);
        expect(launches()).toBe(1);
      });

      test("different harnesses get different servers and passwords", async () => {
        const [a, b] = [newId(), newId()];
        const [ha, hb] = await Promise.all([ensureOpencodeServer(spec(a)), ensureOpencodeServer(spec(b))]);
        expect(ha.url).not.toBe(hb.url);
        expect(ha.password).not.toBe(hb.password);
        expect(launches()).toBe(2);
      });

      test("a dead server is replaced by a fresh one", async () => {
        __forTest.setHealthCacheMs(0);
        const id = newId();
        const first = await ensureOpencodeServer(spec(id));
        process.kill(await pidOf(first), "SIGKILL");
        await waitFor(async () => !(await checkOpencodeServerHealth(first, 300)));
        await hostLeft(first);
        const second = await ensureOpencodeServer(spec(id));
        expect(second.url).not.toBe(first.url);
        expect(second.password).not.toBe(first.password);
        expect(await checkOpencodeServerHealth(second)).toBe(true);
        expect(launches()).toBe(2);
        expect(JSON.parse(readFileSync(__forTest.statePath(id), "utf8")).password).toBe(second.password);
      });

      test("a server the hub lost is probed again within the health-cache window, and replaced when dead", async () => {
        __forTest.setHealthCacheMs(60_000);
        const id = newId();
        const first = await ensureOpencodeServer(spec(id));
        process.kill(await pidOf(first), "SIGKILL");
        await waitFor(async () => !(await checkOpencodeServerHealth(first, 300)));
        await hostLeft(first);
        // Still inside the cache window: without the lost note the dead url is handed out again.
        expect((await ensureOpencodeServer(spec(id))).url).toBe(first.url);
        noteOpencodeServerLost(id);
        expect(getOpencodeServer(id)?.url).toBe(first.url); // the note stops nothing by itself
        const second = await ensureOpencodeServer(spec(id));
        expect(second.url).not.toBe(first.url);
        expect(await checkOpencodeServerHealth(second)).toBe(true);
        noteOpencodeServerLost(newId()); // unknown harness: a no-op
      });
    }

    if (runs("lifecycle")) {
      test("a stopped server is really gone: its process dies and, on a host, the host and its files too", async () => {
        const id = newId();
        const h = await ensureOpencodeServer(spec(id));
        const pid = await pidOf(h);
        if (host === "host") {
          // The server is the host's agent: the host's recorded agent is the stub itself.
          expect(readHostState(liveDataDir, h.hostId!).kind).toBe("ok");
          expect((await hostLiveness(liveDataDir, h.hostId!)).kind).toBe("alive");
        }
        await stopOpencodeServer(id);
        expect(alive(pid)).toBe(false);
        if (host === "host") {
          expect((await hostLiveness(liveDataDir, h.hostId!)).kind).toBe("dead");
          expect(hostFiles(h.hostId!)).toEqual([]); // a stopped server's host leaves nothing behind (P18)
        }
      });

      test("Stop all and quit: stopAllOpencodeServers stops every server this core holds, one that is busy included, and confirms each", async () => {
        const [a, b] = [newId(), newId()];
        const ha = await ensureOpencodeServer(spec(a));
        const hb = await ensureOpencodeServer(spec(b));
        const pids = [await pidOf(ha), await pidOf(hb)];
        noteOpencodeActivity(a); // a server in use: the idle quit would keep it, Stop all ends it
        const stopped = await stopAllOpencodeServers();
        expect(stopped).toContain(a);
        expect(stopped).toContain(b);
        for (const pid of pids) expect(alive(pid)).toBe(false);
        expect(getOpencodeServer(a)).toBeNull();
        expect(getOpencodeServer(b)).toBeNull();
        expect(existsSync(__forTest.statePath(a))).toBe(false);
        if (host === "host") for (const h of [ha, hb]) expect((await hostLiveness(liveDataDir, h.hostId!)).kind).toBe("dead");
      });
    }

    if (runs("adopt")) {
      describe("a planted state file never makes agetor signal a foreign pid", () => {
        const plant = (id: string, pid: number, url: string): void => {
          mkdirSync(__forTest.serverDir(), { recursive: true, mode: 0o700 });
          writeFileSync(
            __forTest.statePath(id),
            JSON.stringify({
              harnessId: id,
              url,
              password: "planted-password",
              tmuxSession: null,
              startedAt: 1,
              hostPid: pid,
            }),
            { mode: 0o600 },
          );
        };
        const withSacrificial = async (fn: (pid: number) => Promise<void>): Promise<void> => {
          const sac = Bun.spawn(["sleep", "120"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
          try {
            await fn(sac.pid);
            expect(alive(sac.pid)).toBe(true);
            expect(sac.exitCode).toBeNull();
          } finally {
            sac.kill("SIGKILL");
            await sac.exited;
          }
        };

        test("adoption of a never-healthy or refused state leaves the pid alone, and does not wait out the grace", async () => {
          await withSacrificial(async (pid) => {
            const [a, b] = [newId(), newId()];
            plant(a, pid, "");
            plant(b, pid, "http://127.0.0.1:9");
            const t0 = Date.now();
            expect(await adoptOpencodeServers()).toEqual([]);
            expect(Date.now() - t0).toBeLessThan(1_500);
            // Under the direct host a live pid that is not our child is never
            // trusted, but its file is kept (it may hold a live server's password).
            // Anywhere else a state with neither a host nor a tmux session is planted: removed.
            expect(existsSync(__forTest.statePath(a))).toBe(host === "direct");
            expect(existsSync(__forTest.statePath(b))).toBe(host === "direct");
          });
        });

        test("stop and ensure over a planted state leave the pid alone", async () => {
          await withSacrificial(async (pid) => {
            const [a, b] = [newId(), newId()];
            plant(a, pid, "http://127.0.0.1:9");
            await stopOpencodeServer(a);
            plant(b, pid, "http://127.0.0.1:9");
            const h = await ensureOpencodeServer(spec(b));
            expect(await checkOpencodeServerHealth(h)).toBe(true);
            expect(h.password).not.toBe("planted-password");
          });
        });

        test.skipIf(host !== "host")("a state that names no host and no session is refused as planted, and the real host is left alone", async () => {
          await withSacrificial(async (pid) => {
            // A copy of a live, healthy server's state with its host taken out: the only thing wrong with it is that.
            const id = newId();
            const h = await ensureOpencodeServer(spec(id));
            const state = JSON.parse(readFileSync(__forTest.statePath(id), "utf8"));
            const { viaHost: _v, hostId: _h, ...rest } = state;
            writeFileSync(__forTest.statePath(id), JSON.stringify({ ...rest, tmuxSession: null, hostPid: pid }), { mode: 0o600 });
            __forTest.forget();
            expect(await adoptOpencodeServers()).toEqual([]);
            expect(getOpencodeServer(id)).toBeNull();
            expect(existsSync(__forTest.statePath(id))).toBe(false);
            expect((await hostLiveness(liveDataDir, h.hostId!)).kind).toBe("alive"); // not signalled, not stopped
          });
        });

        test.skipIf(host !== "host")("a host id that is not a host id, or a url with no host, is refused", async () => {
          const id = newId();
          const h = await ensureOpencodeServer(spec(id));
          const state = JSON.parse(readFileSync(__forTest.statePath(id), "utf8"));
          for (const bad of [{ ...state, hostId: "../../etc/passwd" }, { ...state, hostId: 7 }, { ...state, hostId: undefined }]) {
            writeFileSync(__forTest.statePath(id), JSON.stringify(bad), { mode: 0o600 });
            expect(__forTest.readStateFile(__forTest.statePath(id))).toBeNull();
          }
          writeFileSync(__forTest.statePath(id), JSON.stringify(state), { mode: 0o600 });
          expect(__forTest.readStateFile(__forTest.statePath(id))).toMatchObject({ hostId: h.hostId });
        });
      });

      describe("a live but slow server is never destroyed (I3)", () => {
        test("adoption keeps a server whose info times out, state intact", async () => {
          __forTest.setHealthCacheMs(0);
          const id = newId();
          const h = await ensureOpencodeServer(spec(id));
          const pid = await pidOf(h);
          const stateBefore = readFileSync(__forTest.statePath(id), "utf8");
          __forTest.setHealthTimeoutMs(200);
          slowOn(1_500);
          __forTest.forget();

          const adopted = await adoptOpencodeServers();
          expect(adopted.map((a) => a.harnessId)).toEqual([id]);
          expect(getOpencodeServer(id)?.url).toBe(h.url);
          expect(readFileSync(__forTest.statePath(id), "utf8")).toBe(stateBefore);
          expect(alive(pid)).toBe(true);
          if (host === "host") expect((await hostLiveness(liveDataDir, h.hostId!)).kind).toBe("alive");

          // ensure refuses to replace it...
          await expectRejects(ensureOpencodeServer(spec(id)), /not responding/);
          expect(alive(pid)).toBe(true);
          expect(launches()).toBe(1);
          // ...and reuses it as soon as it answers.
          slowOff();
          const again = await ensureOpencodeServer(spec(id));
          expect(again.url).toBe(h.url);
          expect(launches()).toBe(1);
        });

        test("ensure on a running server that stops answering throws instead of replacing it", async () => {
          __forTest.setHealthCacheMs(0);
          const id = newId();
          const h = await ensureOpencodeServer(spec(id));
          const pid = await pidOf(h);
          __forTest.setHealthTimeoutMs(200);
          slowOn(1_500);
          await expectRejects(ensureOpencodeServer(spec(id)), /not responding/);
          expect(alive(pid)).toBe(true);
          expect(getOpencodeServer(id)).toBe(h);
          expect(existsSync(__forTest.statePath(id))).toBe(true);
          expect(launches()).toBe(1);
          slowOff();
          expect(await ensureOpencodeServer(spec(id))).toBe(h);
        });

        /** Make the host unreachable without touching its process: a wrong key in its state file refuses every connection. */
        const breakHostKey = (hostId: string): string => {
          const file = hostPaths(liveDataDir, hostId).state;
          const before = readFileSync(file, "utf8");
          writeFileSync(file, JSON.stringify({ ...JSON.parse(before), key: "00".repeat(32) }));
          return before;
        };

        test.skipIf(host !== "host")("a host that cannot be reached is unknown, not dead: a slow server is kept", async () => {
          __forTest.setHealthCacheMs(0);
          const id = newId();
          const h = await ensureOpencodeServer(spec(id));
          const pid = await pidOf(h);
          const before = breakHostKey(h.hostId!);
          expect(await hostLiveness(liveDataDir, h.hostId!)).toMatchObject({ kind: "unknown", reason: "process-matches" });
          __forTest.setHealthTimeoutMs(200);
          slowOn(1_500);
          __forTest.forget();
          const adopted = await adoptOpencodeServers();
          expect(adopted.map((a) => a.harnessId)).toEqual([id]);
          expect(existsSync(__forTest.statePath(id))).toBe(true);
          expect(alive(pid)).toBe(true);
          slowOff();
          writeFileSync(hostPaths(liveDataDir, h.hostId!).state, before); // the host is reachable again
          expect((await hostLiveness(liveDataDir, h.hostId!)).kind).toBe("alive");
        });

        test("a server that rejects our password is provably not ours and is cleaned up", async () => {
          const id = newId();
          const h = await ensureOpencodeServer(spec(id));
          const pid = await pidOf(h);
          const state = JSON.parse(readFileSync(__forTest.statePath(id), "utf8"));
          writeFileSync(__forTest.statePath(id), JSON.stringify({ ...state, password: "not-the-password" }), { mode: 0o600 });
          __forTest.forget();
          expect(await adoptOpencodeServers()).toEqual([]);
          expect(existsSync(__forTest.statePath(id))).toBe(false);
          await waitFor(() => !alive(pid));
        });
      });

      describe("health never kills a busy server (I3)", () => {
        const reset = (): Promise<Response> => Promise.reject(Object.assign(new Error("socket closed"), { code: "ECONNRESET" }));
        const refused = (): Promise<Response> => Promise.reject(Object.assign(new Error("Unable to connect"), { code: "ConnectionRefused" }));

        test("a connection reset against a live host is neither adopted-away nor replaced", async () => {
          __forTest.setHealthCacheMs(0);
          const id = newId();
          const h = await ensureOpencodeServer(spec(id));
          const pid = await pidOf(h);
          const stateBefore = readFileSync(__forTest.statePath(id), "utf8");
          __forTest.forget();
          __forTest.setFetchImpl(reset as unknown as typeof fetch);

          expect((await adoptOpencodeServers()).map((a) => a.harnessId)).toEqual([id]);
          expect(readFileSync(__forTest.statePath(id), "utf8")).toBe(stateBefore);
          for (const isBusy of [() => true, () => false, undefined]) {
            await expectRejects(ensureOpencodeServer({ ...spec(id), isBusy }), /not responding/);
          }
          expect(alive(pid)).toBe(true);
          expect(launches()).toBe(1);
          expect(getOpencodeServer(id)?.url).toBe(h.url);
          __forTest.setFetchImpl(null);
          expect((await ensureOpencodeServer(spec(id))).url).toBe(h.url);
        });

        test("a refused connection is dead, but a busy turn still blocks the restart", async () => {
          __forTest.setHealthCacheMs(0);
          const id = newId();
          const h = await ensureOpencodeServer(spec(id));
          const pid = await pidOf(h);
          __forTest.setFetchImpl(refused as unknown as typeof fetch);
          await expectRejects(ensureOpencodeServer({ ...spec(id), isBusy: () => true }), /not responding/);
          await expectRejects(ensureOpencodeServer({ ...spec(id), isBusy: () => { throw new Error("no gate"); } }), /not responding/);
          expect(alive(pid)).toBe(true);
          expect(launches()).toBe(1);
          // Idle: the same proof replaces it.
          __forTest.setFetchImpl(null);
          const live = await ensureOpencodeServer(spec(id)); // still the same, healthy server
          expect(live.url).toBe(h.url);
          // Only the first probe is refused; the replacement's own probes must go through.
          let n = 0;
          __forTest.setFetchImpl(((...a: Parameters<typeof fetch>) => (n++ < 1 ? refused() : fetch(...a))) as typeof fetch);
          const next = await ensureOpencodeServer({ ...spec(id), isBusy: () => false });
          expect(next.url).not.toBe(h.url);
          expect(launches()).toBe(2);
        });

        test("a single 401 is re-probed, a persistent one is proof", async () => {
          __forTest.setHealthCacheMs(0);
          const id = newId();
          const h = await ensureOpencodeServer(spec(id));
          let n = 0;
          __forTest.setFetchImpl(((...a: Parameters<typeof fetch>) => (n++ < 1 ? Promise.resolve(new Response("no", { status: 401 })) : fetch(...a))) as typeof fetch);
          expect((await ensureOpencodeServer(spec(id))).url).toBe(h.url); // transient 401: kept
          expect(launches()).toBe(1);

          const pid = await pidOf(h);
          writeFileSync(path.join(stubDir, "unauth"), "");
          __forTest.setFetchImpl(null);
          await expectRejects(ensureOpencodeServer({ ...spec(id), isBusy: () => true }), /not responding/);
          expect(alive(pid)).toBe(true);
        });
      });
    }

    if (runs("restart")) {
      describe("only the registry saying the host is dead counts as gone", () => {
        test.skipIf(host !== "host")("a host that never answers never confirms a stop: the server and its state stay", async () => {
          const id = newId();
          const h = await ensureOpencodeServer(spec(id));
          const pid = await pidOf(h);
          const stateBefore = readFileSync(__forTest.statePath(id), "utf8");
          __forTest.setStopWaitsMs(200, 200);
          const hostStateFile = hostPaths(liveDataDir, h.hostId!).state;
          const hostStateBefore = readFileSync(hostStateFile, "utf8");
          writeFileSync(hostStateFile, JSON.stringify({ ...JSON.parse(hostStateBefore), key: "00".repeat(32) })); // refuses every connection
          expect(await stopOpencodeServer(id)).toBe(false);
          expect(alive(pid)).toBe(true);
          expect(getOpencodeServer(id)?.url).toBe(h.url);
          expect(readFileSync(__forTest.statePath(id), "utf8")).toBe(stateBefore);
          expect(await checkOpencodeServerHealth(h)).toBe(true);
          writeFileSync(hostStateFile, hostStateBefore); // reachable again: the next stop really stops it
          __forTest.setStopWaitsMs(5_000, 10_000);
          expect(await stopOpencodeServer(id)).toBe(true);
          expect(alive(pid)).toBe(false);
          expect(existsSync(__forTest.statePath(id))).toBe(false);
        });
      });
    }

    if (runs("lifecycle")) {
      describe("a quit that cannot await", () => {
        test("stopIdleOpencodeServersSync stops idle servers before it returns, never a busy one", async () => {
          __forTest.setSyncStopWaitMs(10_000); // a host ends its server by itself a moment after the release
          const [idle, working, gate] = [newId(), newId(), newId()];
          const hi = await ensureOpencodeServer(spec(idle));
          const hw = await ensureOpencodeServer(spec(working));
          const hg = await ensureOpencodeServer(spec(gate));
          const idlePid = await pidOf(hi);
          const stopped = stopIdleOpencodeServersSync((hid) => {
            if (hid === working) return true;
            if (hid === gate) throw new Error("gate unavailable");
            return false;
          });
          // Synchronous effects: already visible with no await in between.
          expect(stopped).toEqual([idle]);
          expect(getOpencodeServer(idle)).toBeNull();
          expect(existsSync(__forTest.statePath(idle))).toBe(false);
          expect(existsSync(__forTest.logPath(idle))).toBe(false);
          await waitFor(() => !alive(idlePid), 20_000);
          if (host === "host") expect(existsSync(hostPaths(liveDataDir, hi.hostId!).state)).toBe(false); // released: the host's state is gone
          expect(await checkOpencodeServerHealth(hw)).toBe(true);
          expect(await checkOpencodeServerHealth(hg)).toBe(true);
          expect(existsSync(__forTest.statePath(working))).toBe(true);
          expect(stopIdleOpencodeServersSync(() => false).sort()).toEqual([gate, working].sort());
        });

        test.skipIf(host !== "host")("a quit releases a host by deleting its state: the host ends its server by itself, with no signal from here", async () => {
          const id = newId();
          const h = await ensureOpencodeServer(spec(id));
          const pid = await pidOf(h);
          __forTest.setSyncStopWaitMs(10_000);
          expect(existsSync(hostPaths(liveDataDir, h.hostId!).state)).toBe(true);
          expect(stopIdleOpencodeServersSync(() => false)).toEqual([id]);
          // Synchronous: the state is gone, and by the time the call returned the host process was gone too.
          expect(existsSync(hostPaths(liveDataDir, h.hostId!).state)).toBe(false);
          await waitFor(() => !alive(pid), 20_000);
          expect(getOpencodeServer(id)).toBeNull();
          expect(existsSync(__forTest.statePath(id))).toBe(false);
        });


        test.skipIf(host !== "host")("S9: a server whose host was released (its .json gone) is never adopted by the next core, while it is still answering", async () => {
          const id = newId();
          setEnv("AGETOR_HOST_STATE_CHECK_MS", "2500"); // this host must not see the release before the adoption below does
          let h: Awaited<ReturnType<typeof ensureOpencodeServer>>;
          try {
            h = await ensureOpencodeServer(spec(id));
          } finally {
            setEnv("AGETOR_HOST_STATE_CHECK_MS", "300");
          }
          const pid = await pidOf(h);
          const stateBefore = readFileSync(__forTest.statePath(id), "utf8");
          unlinkSync(hostPaths(liveDataDir, h.hostId!).state); // the release a quit makes: the host leaves by itself within 30 s
          __forTest.forget(); // the core went away and a new one starts
          expect(alive(pid)).toBe(true);
          expect(await adoptOpencodeServers()).toEqual([]); // adopted, it would die under the first turn given to it
          expect(getOpencodeServer(id)).toBeNull();
          expect(alive(pid)).toBe(true); // nothing was signalled
          expect(readFileSync(__forTest.statePath(id), "utf8")).toBe(stateBefore); // and nothing deleted on a guess
          await waitFor(() => !alive(pid), 20_000); // the released host ends its server by itself, as designed
        });

        test("a server that outlives its kill is not reported stopped: it stays registered and keeps its state until it really is gone", async () => {
          const id = newId();
          const h = await ensureOpencodeServer(spec(id, { STUB_MODE: "stubborn" }));
          const pid = await pidOf(h);
          const hostState = h.hostId ? readHostState(liveDataDir, h.hostId) : null;
          const hostPid = hostState?.kind === "ok" ? hostState.state.host.pid : null;
          __forTest.setSyncStopWaitMs(host === "host" ? 100 : 300); // under the host's own kill delay (300 ms)
          try {
            // The SIGTERM (direct) or the release (host) was sent and the server ignores it: the stop is not confirmed.
            expect(stopIdleOpencodeServersSync(() => false)).toEqual([]);
            expect(alive(pid)).toBe(true);
            expect(getOpencodeServer(id)).toBe(h);
            expect(JSON.parse(readFileSync(__forTest.statePath(id), "utf8")).password).toBe(h.password);
            if (host === "direct") expect(existsSync(__forTest.logPath(id))).toBe(true);
          } finally {
            try {
              process.kill(pid, "SIGKILL");
            } catch {
              /* a released host already ended it */
            }
          }
          await waitFor(() => !alive(pid), 20_000);
          // A host that was released ends itself once its agent is gone. (Its liveness reads "starting" for 30 s after the
          // release, which deleted its state file: never "dead" on that word, so the wait is for its process.)
          if (hostPid !== null) await waitFor(() => !alive(hostPid), 20_000);
          // Once it is really gone, the next quit stops it and its files go.
          expect(stopIdleOpencodeServersSync(() => false)).toEqual([id]);
          expect(getOpencodeServer(id)).toBeNull();
          expect(existsSync(__forTest.statePath(id))).toBe(false);
        });


        test.skipIf(host !== "host")("a host that already ended counts as stopped and its files go", async () => {
          const id = newId();
          const h = await ensureOpencodeServer(spec(id));
          const pid = await pidOf(h);
          process.kill(pid, "SIGKILL"); // the server dies, so its host ends by itself
          await waitFor(async () => (await hostLiveness(liveDataDir, h.hostId!)).kind === "dead", 20_000);
          expect(stopIdleOpencodeServersSync(() => false)).toEqual([id]);
          expect(existsSync(__forTest.statePath(id))).toBe(false);
        });

        test("a wedged ps on a quit is bounded: nothing is reported stopped on its word, and nothing throws", async () => {
          const id = newId();
          const h = await ensureOpencodeServer(spec(id, { STUB_MODE: "stubborn" }));
          const pid = await pidOf(h);
          const pidFile = path.join(stubDir, "ps.pid");
          const wrapper = path.join(stubDir, "ps-hang");
          writeFileSync(wrapper, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 30\n`);
          chmodSync(wrapper, 0o755);
          __forTest.setPsBin(wrapper);
          __forTest.setSyncPsTimeoutMs(1_500); // room for the wrapper to start on a loaded machine
          __forTest.setSyncStopWaitMs(300);
          const t0 = Date.now();
          expect(stopIdleOpencodeServersSync(() => false)).toEqual([]); // the server ignores the stop and ps cannot say otherwise
          expect(Date.now() - t0).toBeLessThan(10_000);
          expect(getOpencodeServer(id)).toBe(h);
          expect(existsSync(__forTest.statePath(id))).toBe(true);
          await waitFor(() => existsSync(pidFile));
          await waitFor(() => !alive(Number(readFileSync(pidFile, "utf8")))); // the wedged ps was killed at its bound
          process.kill(pid, "SIGKILL");
        });

        test("a server of an earlier Agetor (a tmux session) is not ours to stop: a quit leaves it and its state alone", async () => {
          const id = newId();
          const h = await ensureOpencodeServer(spec(id));
          const pid = await pidOf(h);
          const state = JSON.parse(readFileSync(__forTest.statePath(id), "utf8"));
          const { viaHost: _v, hostId: _h, hostPid: _p, ...rest } = state;
          writeFileSync(__forTest.statePath(id), JSON.stringify({ ...rest, tmuxSession: __forTest.sessionNameFor(id) }), { mode: 0o600 });
          __forTest.forget();
          expect((await adoptOpencodeServers()).map((a) => a.tmuxSession)).toEqual([__forTest.sessionNameFor(id)]);
          expect(stopIdleOpencodeServersSync(() => false)).toEqual([]);
          expect(alive(pid)).toBe(true);
          expect(existsSync(__forTest.statePath(id))).toBe(true);
          expect(await checkOpencodeServerHealth(h)).toBe(true);
        });
      });
    }

    if (runs("restart")) {
      describe("the server directory is re-verified before every write and unlink (S12)", () => {
        /** Move the real dir aside and put a symlink to `evil` in its place. */
        function swapForSymlink(id: string): { evil: string; decoys: Map<string, string> } {
          const dir = __forTest.serverDir();
          const evil = mkdtempSync(path.join(STUB_ROOT, "evil-"));
          const decoys = new Map<string, string>();
          for (const ext of ["json", "env", "log"]) {
            const f = path.join(evil, `${id}.${ext}`);
            writeFileSync(f, `decoy-${ext}`);
            decoys.set(f, `decoy-${ext}`);
          }
          renameSync(dir, `${dir}.moved`);
          symlinkSync(evil, dir);
          return { evil, decoys };
        }
        const untouched = (evil: string, decoys: Map<string, string>): void => {
          expect(readdirSync(evil).sort()).toEqual([...decoys.keys()].map((f) => path.basename(f)).sort());
          for (const [f, content] of decoys) expect(readFileSync(f, "utf8")).toBe(content);
        };

        test("a symlinked dir swapped in after ensure: stopOpencodeServer still stops the server but unlinks nothing through the link", async () => {
          const id = newId();
          const h = await ensureOpencodeServer(spec(id));
          const pid = await pidOf(h);
          const { evil, decoys } = swapForSymlink(id);
          await stopOpencodeServer(id);
          expect(alive(pid)).toBe(false);
          expect(getOpencodeServer(id)).toBeNull();
          untouched(evil, decoys);
        });

        test("the sync quit stop likewise unlinks nothing through the link", async () => {
          __forTest.setSyncStopWaitMs(10_000);
          const id = newId();
          await ensureOpencodeServer(spec(id));
          const { evil, decoys } = swapForSymlink(id);
          expect(stopIdleOpencodeServersSync(() => false)).toEqual([id]);
          untouched(evil, decoys);
        });

        test("a write into a swapped dir is refused", async () => {
          const id = newId();
          await ensureOpencodeServer(spec(id));
          const { evil, decoys } = swapForSymlink(id);
          expect(() => __forTest.writePrivateFile(path.join(__forTest.serverDir(), `${id}.json`), "{}")).toThrow(/plain directory|resolves somewhere else/);
          untouched(evil, decoys);
        });

        test("a start whose dir is swapped mid-start fails without writing or unlinking through the link, and stops the server it launched (SF6)", async () => {
          __forTest.setStartBudgetMs(8_000);
          const id = newId();
          rmSync(path.join(stubDir, "pid"), { force: true });
          // Hold the start in its health probe (a slow /api/info) and swap only
          // once the stub reports the probe is in flight: the manager is then
          // past every log read, so the swap lands right before the final state
          // write, however loaded the machine is.
          slowOn(700);
          try {
            const pending = ensureOpencodeServer(spec(id)).then(() => null, (e: Error) => e);
            await waitFor(() => existsSync(path.join(stubDir, "probed")), 10_000);
            const pid = Number(readFileSync(path.join(stubDir, "pid"), "utf8"));
            expect(pid).toBeGreaterThan(1);
            const { evil, decoys } = swapForSymlink(id);
            const err = await pending;
            expect(err).toBeInstanceOf(Error);
            expect(String(err?.message)).toMatch(/directory/); // the dir check refused, not a timeout
            untouched(evil, decoys);
            expect(getOpencodeServer(id)).toBeNull();
            // The launched server did not outlive the failed start.
            expect(alive(pid)).toBe(false);
            if (host === "host") expect(await __forTest.findServerHosts(id)).toEqual([]); // the host it launched was stopped too
          } finally {
            slowOff();
          }
        }, 30_000);

        test("a swapped parent directory (a symlink to a copy) is refused too", () => {
          const base = mkdtempSync(path.join(STUB_ROOT, "parent-swap-"));
          const parent = path.join(base, "data");
          const dir = path.join(parent, "opencode-servers");
          __forTest.setServerDir(dir);
          __forTest.ensureServerDir();
          writeFileSync(path.join(dir, "x.json"), "{}", { mode: 0o600 });
          expect(() => __forTest.verifyServerDir()).not.toThrow();
          // The copy passes every lstat, owner and realpath check: only the pin catches it.
          cpSync(parent, `${parent}.copy`, { recursive: true });
          renameSync(parent, `${parent}.moved`);
          symlinkSync(`${parent}.copy`, parent);
          expect(() => __forTest.verifyServerDir()).toThrow(/replaced/);
          expect(() => __forTest.writePrivateFile(path.join(dir, "y.json"), "{}")).toThrow(/replaced/);
          expect(existsSync(path.join(`${parent}.copy`, "opencode-servers", "y.json"))).toBe(false);
          expect(() => __forTest.ensureServerDir()).toThrow(/replaced/);
        });

        test("a server directory removed and made again by this process is accepted", () => {
          const dir = path.join(mkdtempSync(path.join(STUB_ROOT, "remade-")), "opencode-servers");
          __forTest.setServerDir(dir);
          __forTest.ensureServerDir();
          rmSync(dir, { recursive: true });
          expect(() => __forTest.ensureServerDir()).not.toThrow();
          expect(() => __forTest.verifyServerDir()).not.toThrow();
        });

        test("a state file in a swapped dir is not read, so it never names what to kill", async () => {
          const id = newId();
          await ensureOpencodeServer(spec(id));
          const { evil } = swapForSymlink(id);
          // A decoy that looks like a perfectly good state file.
          writeFileSync(path.join(evil, `${id}.json`), JSON.stringify({ harnessId: id, url: "", password: "x", tmuxSession: __forTest.sessionNameFor(id), startedAt: 1 }), { mode: 0o600 });
          expect(__forTest.verifyServerDir).toThrow();
          __forTest.forget();
          expect(await adoptOpencodeServers()).toEqual([]);
          expect(existsSync(path.join(evil, `${id}.json`))).toBe(true); // not even "cleaned up"
        });

        test("an intact dir passes", () => {
          __forTest.setServerDir(mkdtempSync(path.join(STUB_ROOT, "intact-")));
          expect(() => __forTest.verifyServerDir()).not.toThrow();
        });
      });
    }

    if (runs("adopt")) {
      describe("classifyOpencodeServer", () => {
        const slow = (ms: number): void => writeFileSync(path.join(stubDir, "slow"), String(ms));

        test("unknown when this core holds no server for the harness", async () => {
          expect(await classifyOpencodeServer(newId())).toBe("unknown");
        });

        test("alive for a server that answers", async () => {
          const id = newId();
          await ensureOpencodeServer(spec(id));
          expect(await classifyOpencodeServer(id)).toBe("alive");
        });

        test("dead once the server process is gone, and it removes nothing itself", async () => {
          const id = newId();
          const h = await ensureOpencodeServer(spec(id));
          process.kill(await pidOf(h), "SIGKILL");
          await waitFor(async () => !(await checkOpencodeServerHealth(h, 300)));
          expect(await classifyOpencodeServer(id, 500)).toBe("dead");
          expect(getOpencodeServer(id)).toBe(h);
          expect(existsSync(__forTest.statePath(id))).toBe(true);
        });

        test("dead when the password is rejected twice in a row", async () => {
          const id = newId();
          await ensureOpencodeServer(spec(id));
          writeFileSync(path.join(stubDir, "unauth"), "");
          expect(await classifyOpencodeServer(id, 500)).toBe("dead");
        });

        test("unresponsive, not dead, for a live host that only times out", async () => {
          const id = newId();
          const h = await ensureOpencodeServer(spec(id));
          const pid = await pidOf(h);
          slow(3_000);
          expect(await classifyOpencodeServer(id, 150)).toBe("unresponsive");
          expect(alive(pid)).toBe(true);
          expect(getOpencodeServer(id)).toBe(h);
          rmSync(path.join(stubDir, "slow"), { force: true });
          expect(await classifyOpencodeServer(id, 1_000)).toBe("alive"); // it recovered
        });

        test("unknown while the harness's server is being replaced", async () => {
          __forTest.setHealthCacheMs(0);
          const id = newId();
          const first = await ensureOpencodeServer(spec(id));
          process.kill(await pidOf(first), "SIGKILL");
          await waitFor(async () => !(await checkOpencodeServerHealth(first, 300)));
          const replacing = ensureOpencodeServer(spec(id));
          expect(await classifyOpencodeServer(id, 500)).toBe("unknown");
          await replacing;
        });
      });

      describe("adoption is parallel and bounded", () => {
        test("slow servers are judged concurrently, not one after another", async () => {
          __forTest.setHealthCacheMs(0);
          const ids = [newId(), newId(), newId()];
          const hs = await Promise.all(ids.map((id) => ensureOpencodeServer(spec(id))));
          const pids = await Promise.all(hs.map(pidOf));
          __forTest.setHealthTimeoutMs(250); // each judgement: 250 + 500 ms
          slowOn(2_000);
          __forTest.forget();
          const t0 = Date.now();
          const adopted = await adoptOpencodeServers();
          const took = Date.now() - t0;
          expect(adopted.map((a) => a.harnessId).sort()).toEqual([...ids].sort());
          expect(took).toBeLessThan(1_300); // serial would be >= 2.25 s
          for (const id of ids) expect(existsSync(__forTest.statePath(id))).toBe(true);
          for (const pid of pids) expect(alive(pid)).toBe(true);
        });

        test("a server undecided at the budget is kept unhealthy, and a late verdict cannot kill it", async () => {
          __forTest.setHealthCacheMs(0);
          const id = newId();
          const h = await ensureOpencodeServer(spec(id));
          const pid = await pidOf(h);
          const stateBefore = readFileSync(__forTest.statePath(id), "utf8");
          // Slow, then a persistent 401 (two answers of 300 ms each): judged
          // "dead", but only after ~600 ms, well past the 150 ms budget.
          __forTest.setHealthTimeoutMs(400);
          writeFileSync(path.join(stubDir, "unauth"), "");
          slowOn(300);
          __forTest.setAdoptBudgetMs(150);
          __forTest.forget();
          const adopted = await adoptOpencodeServers();
          expect(adopted.map((a) => a.harnessId)).toEqual([id]);
          await __forTest.adoptionSettled(); // the late verdict has landed
          expect(alive(pid)).toBe(true);
          expect(readFileSync(__forTest.statePath(id), "utf8")).toBe(stateBefore);
          expect(getOpencodeServer(id)?.url).toBe(h.url);
        });
      });
    }

    if (runs("restart")) {
      test("stop never acts on a state file that names another harness's server", async () => {
        const [victim, other] = [newId(), newId()];
        const hv = await ensureOpencodeServer(spec(victim));
        const pid = await pidOf(hv);
        mkdirSync(__forTest.serverDir(), { recursive: true, mode: 0o700 });
        writeFileSync(__forTest.statePath(other), readFileSync(__forTest.statePath(victim), "utf8"), { mode: 0o600 });
        await stopOpencodeServer(other);
        expect(existsSync(__forTest.statePath(other))).toBe(false);
        expect(alive(pid)).toBe(true);
        expect(await checkOpencodeServerHealth(hv)).toBe(true);
        expect(existsSync(__forTest.statePath(victim))).toBe(true);
      });

      describe("a changed launch (bin, env, cwd) is noticed", () => {
        test("an idle server is restarted on the new settings", async () => {
          const id = newId();
          const a = await ensureOpencodeServer(spec(id, { STUB_EXTRA: "one" }));
          const same = await ensureOpencodeServer(spec(id, { STUB_EXTRA: "one" }));
          expect(same).toBe(a);
          expect(same.stale).toBeUndefined();
          const b = await ensureOpencodeServer({ ...spec(id, { STUB_EXTRA: "two" }), isBusy: () => false });
          expect(b.url).not.toBe(a.url);
          expect(b.stale).toBeUndefined();
          expect(readFileSync(path.join(stubDir, "extra"), "utf8")).toBe("two");
          expect(launches()).toBe(2);
          expect(await checkOpencodeServerHealth(a, 300)).toBe(false);
          // Only the digest is stored, never the env values.
          const raw = readFileSync(__forTest.statePath(id), "utf8");
          expect(JSON.parse(raw).fingerprint).toMatch(/^[0-9a-f]{64}$/);
          expect(raw).not.toContain("two");
        });

        test("a busy server is kept and the handle says it is stale", async () => {
          const id = newId();
          const a = await ensureOpencodeServer(spec(id, { STUB_EXTRA: "one" }));
          const kept = await ensureOpencodeServer({ ...spec(id, { STUB_EXTRA: "two" }), isBusy: () => true });
          expect(kept.stale).toBe(true);
          expect(kept.url).toBe(a.url);
          expect(kept.password).toBe(a.password);
          const unsure = await ensureOpencodeServer({ ...spec(id, { STUB_EXTRA: "two" }), isBusy: () => { throw new Error("no gate"); } });
          expect(unsure.stale).toBe(true);
          expect(launches()).toBe(1);
          expect(await checkOpencodeServerHealth(a)).toBe(true);
          // Once idle, the same request restarts it.
          const fresh = await ensureOpencodeServer({ ...spec(id, { STUB_EXTRA: "two" }), isBusy: () => false });
          expect(fresh.url).not.toBe(a.url);
          expect(fresh.stale).toBeUndefined();
        });

        test("a settings change never hands back a dead server as stale on the health cache alone", async () => {
          __forTest.setHealthCacheMs(60_000);
          const id = newId();
          const a = await ensureOpencodeServer(spec(id, { STUB_EXTRA: "one" }));
          process.kill(await pidOf(a), "SIGKILL");
          await waitFor(async () => !(await checkOpencodeServerHealth(a, 300)));
          await hostLeft(a); // its host may still be writing the exit down, and counts as alive until then
          // Busy, so a live server would be kept as stale; this one is dead, so it is replaced.
          const next = await ensureOpencodeServer({ ...spec(id, { STUB_EXTRA: "two" }), isBusy: () => true });
          expect(next.stale).toBeUndefined();
          expect(next.url).not.toBe(a.url);
          expect(await checkOpencodeServerHealth(next)).toBe(true);
          expect(launches()).toBe(2);
        });

        test("a changed cwd counts, and so does an adopted server's launch", async () => {
          const id = newId();
          const a = await ensureOpencodeServer(spec(id));
          __forTest.forget();
          await adoptOpencodeServers();
          const moved = await ensureOpencodeServer({ ...spec(id), cwd: mkdtempSync(path.join(STUB_ROOT, "cwd-")) });
          expect(moved.url).not.toBe(a.url);
          expect(launches()).toBe(2);
        });

        describe("the server itself is asked before a settings restart (C4)", () => {
          test("a session executing on the server keeps it, as stale", async () => {
            const id = newId();
            const a = await ensureOpencodeServer(spec(id, { STUB_EXTRA: "one" }));
            writeFileSync(path.join(stubDir, "active"), ""); // the server reports ses_busy running
            const kept = await ensureOpencodeServer({ ...spec(id, { STUB_EXTRA: "two" }), isBusy: () => false });
            expect(kept.stale).toBe(true);
            expect(kept.url).toBe(a.url);
            expect(kept.startedAt).toBe(a.startedAt);
            expect(launches()).toBe(1);
            expect(await checkOpencodeServerHealth(a)).toBe(true);
          });

          test("a failed or slow session/active keeps it, as stale", async () => {
            const id = newId();
            const a = await ensureOpencodeServer(spec(id, { STUB_EXTRA: "one" }));
            writeFileSync(path.join(stubDir, "active-fail"), "");
            const failed = await ensureOpencodeServer({ ...spec(id, { STUB_EXTRA: "two" }), isBusy: () => false });
            expect(failed).toMatchObject({ stale: true, url: a.url, startedAt: a.startedAt });
            rmSync(path.join(stubDir, "active-fail"), { force: true });
            // An answer slower than the gate's bound counts as no answer.
            __forTest.setRestartGateTimeoutMs(150);
            __forTest.setHealthCacheMs(60_000); // only the gate sees the slow server
            slowOn(1_000);
            const slow = await ensureOpencodeServer({ ...spec(id, { STUB_EXTRA: "two" }), isBusy: () => false });
            expect(slow).toMatchObject({ stale: true, url: a.url, startedAt: a.startedAt });
            slowOff();
            expect(launches()).toBe(1);
          });

          test("an idle server is restarted as before", async () => {
            const id = newId();
            const a = await ensureOpencodeServer(spec(id, { STUB_EXTRA: "one" }));
            const b = await ensureOpencodeServer({ ...spec(id, { STUB_EXTRA: "two" }), isBusy: () => false });
            expect(b.stale).toBeUndefined();
            expect(b.startedAt).not.toBe(a.startedAt);
            expect(b.url).not.toBe(a.url);
            expect(launches()).toBe(2);
          });
        });
      });

      test.skipIf(host !== "host")("a stop the host never confirms keeps the record and the state (SF7)", async () => {
        const id = newId();
        const h = await ensureOpencodeServer(spec(id));
        const stateBefore = readFileSync(__forTest.statePath(id), "utf8");
        // The host refuses every connection, so `stop` can only come back unanswered.
        const hostStateFile = hostPaths(liveDataDir, h.hostId!).state;
        const hostStateBefore = readFileSync(hostStateFile, "utf8");
        writeFileSync(hostStateFile, JSON.stringify({ ...JSON.parse(hostStateBefore), key: "00".repeat(32) }));
        __forTest.setStopWaitsMs(200, 200);
        __forTest.setIdleMs(0);
        expect(await stopOpencodeServer(id)).toBe(false);
        expect(getOpencodeServer(id)?.url).toBe(h.url);
        expect(readFileSync(__forTest.statePath(id), "utf8")).toBe(stateBefore);
        // The sweep does not report it stopped, so its caller keeps the hub.
        expect(await opencodeIdleSweep(Date.now() + 1_000, () => false)).toEqual([]);
        expect(getOpencodeServer(id)?.url).toBe(h.url);
        expect(await checkOpencodeServerHealth(h)).toBe(true);
        // Reachable again: the next sweep judges it again and really stops it.
        writeFileSync(hostStateFile, hostStateBefore);
        __forTest.setStopWaitsMs(5_000, 10_000);
        expect(await opencodeIdleSweep(Date.now() + 1_000, () => false)).toEqual([id]);
        expect(getOpencodeServer(id)).toBeNull();
        expect(existsSync(__forTest.statePath(id))).toBe(false);
      }, 20_000);

      test.skipIf(host !== "direct")("a state file with no session name is adopted only for a child this process spawned", async () => {
        const sac = Bun.spawn(["sleep", "120"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
        try {
          // A copy of a live, healthy server's state naming a pid that is not ours.
          const id = newId();
          await ensureOpencodeServer(spec(id));
          const state = JSON.parse(readFileSync(__forTest.statePath(id), "utf8"));
          expect(state.tmuxSession).toBeNull();
          writeFileSync(__forTest.statePath(id), JSON.stringify({ ...state, hostPid: sac.pid }), { mode: 0o600 });
          __forTest.forget();
          expect(await adoptOpencodeServers()).toEqual([]);
          expect(getOpencodeServer(id)).toBeNull();
          // Not adopted, not signalled, and kept: it may be an earlier core's
          // live server, and this file is the only copy of its password.
          const kept = readFileSync(__forTest.statePath(id), "utf8");
          expect(JSON.parse(kept)).toEqual({ ...state, hostPid: sac.pid });
          expect(sac.exitCode).toBeNull();
          // ensure never adopts it either: it starts its own server.
          writeFileSync(__forTest.statePath(id), JSON.stringify({ ...state, hostPid: sac.pid }), { mode: 0o600 });
          const fresh = await ensureOpencodeServer(spec(id));
          expect(fresh.password).not.toBe(state.password);
          expect(launches()).toBe(2);
          expect(sac.exitCode).toBeNull();
          // The genuine article (this process's own child) is still adopted.
          __forTest.forget();
          expect((await adoptOpencodeServers()).map((a) => a.harnessId)).toEqual([id]);
        } finally {
          sac.kill("SIGKILL");
          await sac.exited;
        }
        // A file naming a pid that is provably dead is removed.
        const dead = newId();
        mkdirSync(__forTest.serverDir(), { recursive: true, mode: 0o700 });
        writeFileSync(
          __forTest.statePath(dead),
          JSON.stringify({ harnessId: dead, url: "http://127.0.0.1:9", password: "p", tmuxSession: null, startedAt: 1, hostPid: sac.pid }),
          { mode: 0o600 },
        );
        expect(await adoptOpencodeServers()).toEqual([]);
        expect(existsSync(__forTest.statePath(dead))).toBe(false);
      });
    }

    if (runs("adopt")) {
      describe("state file hygiene", () => {
        const planted = (id: string): { harnessId: string; url: string; password: string; tmuxSession: null; startedAt: number } => ({
          harnessId: id,
          url: "http://127.0.0.1:9",
          password: "planted-password",
          tmuxSession: null,
          startedAt: 1,
        });

        /** A healthy server whose state file would be adopted if it were trusted. */
        async function liveServer(id: string): Promise<{ h: Handle; pid: number; json: string }> {
          const h = await ensureOpencodeServer(spec(id));
          const pid = await pidOf(h);
          const json = readFileSync(__forTest.statePath(id), "utf8");
          __forTest.forget(); // a new core
          return { h, pid, json };
        }
        const reap = (pid: number): void => {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            /* already gone */
          }
        };

        test("a state file broader than 0600 is refused, not adopted", async () => {
          const id = newId();
          const { h, pid } = await liveServer(id);
          chmodSync(__forTest.statePath(id), 0o644);
          const next = await ensureOpencodeServer(spec(id));
          expect(next.password).not.toBe(h.password);
          expect(launches()).toBe(2);
          expect(modeOf(__forTest.statePath(id))).toBe(0o600);
          reap(pid);
        });

        test("a symlinked state file is not followed", async () => {
          const id = newId();
          const { h, pid, json } = await liveServer(id);
          const target = path.join(STUB_ROOT, `target-${id}.json`);
          writeFileSync(target, json, { mode: 0o600 });
          unlinkSync(__forTest.statePath(id));
          symlinkSync(target, __forTest.statePath(id));
          const next = await ensureOpencodeServer(spec(id));
          expect(next.password).not.toBe(h.password);
          expect(launches()).toBe(2);
          expect(readFileSync(target, "utf8")).toBe(json); // untouched
          expect(statSync(__forTest.statePath(id)).isFile()).toBe(true);
          expect(lstatSync(__forTest.statePath(id)).isSymbolicLink()).toBe(false);
          expect(modeOf(__forTest.statePath(id))).toBe(0o600);
          reap(pid);
        });

        test("a state file for another harness id is refused", async () => {
          const id = newId();
          const other = newId();
          const { h, pid, json } = await liveServer(id);
          writeFileSync(__forTest.statePath(other), json, { mode: 0o600 }); // filed under the wrong name
          const next = await ensureOpencodeServer(spec(other));
          expect(next.password).not.toBe(h.password);
          expect(launches()).toBe(2);
          reap(pid);
        });

        test("garbage and a non-loopback url are regenerated", async () => {
          const a = newId();
          const b = newId();
          mkdirSync(__forTest.serverDir(), { recursive: true, mode: 0o700 });
          writeFileSync(__forTest.statePath(a), "{not json", { mode: 0o600 });
          writeFileSync(__forTest.statePath(b), JSON.stringify({ ...planted(b), url: "http://evil.example:80" }), { mode: 0o600 });
          const [ha, hb] = await Promise.all([ensureOpencodeServer(spec(a)), ensureOpencodeServer(spec(b))]);
          expect(ha.url).toMatch(/^http:\/\/127\.0\.0\.1:/);
          expect(hb.url).toMatch(/^http:\/\/127\.0\.0\.1:/);
        });
      });
    }

    if (runs("lifecycle")) {
      test("adopt keeps a healthy server and cleans a dead one", async () => {
        const [live, dead, crashed] = [newId(), newId(), newId()];
        const hl = await ensureOpencodeServer(spec(live));
        const hd = await ensureOpencodeServer(spec(dead));
        process.kill(await pidOf(hd), "SIGKILL");
        await waitFor(async () => !(await checkOpencodeServerHealth(hd, 300)));
        // A start that never became healthy leaves an empty-url state.
        writeFileSync(
          __forTest.statePath(crashed),
          JSON.stringify({ harnessId: crashed, url: "", password: "x", tmuxSession: __forTest.sessionNameFor(crashed), startedAt: 1 }),
          { mode: 0o600 },
        );
        // ...and so does one that died between the host's launch and the first answer (a host server with no host id yet).
        const crashedHost = newId();
        if (host === "host") {
          writeFileSync(__forTest.statePath(crashedHost), JSON.stringify({ harnessId: crashedHost, url: "", password: "x", tmuxSession: null, viaHost: true, startedAt: 1 }), { mode: 0o600 });
        }
        __forTest.forget(); // a new core: nothing in memory

        const adopted = await adoptOpencodeServers();
        expect(adopted.map((a) => a.harnessId)).toEqual([live]);
        expect(adopted[0]).toMatchObject({ url: hl.url, password: hl.password });
        expect(getOpencodeServer(live)?.url).toBe(hl.url);
        expect(getOpencodeServer(dead)).toBeNull();
        expect(existsSync(__forTest.statePath(dead))).toBe(false);
        expect(existsSync(__forTest.statePath(crashed))).toBe(false);
        expect(existsSync(__forTest.statePath(crashedHost))).toBe(false);
        expect(await checkOpencodeServerHealth(hl)).toBe(true);
        expect(launches()).toBe(2); // adoption never launches
      });

      test("an adopted server is reused by ensure, not relaunched", async () => {
        const id = newId();
        const h = await ensureOpencodeServer(spec(id));
        __forTest.forget();
        await adoptOpencodeServers();
        const again = await ensureOpencodeServer(spec(id));
        expect(again.url).toBe(h.url);
        expect(launches()).toBe(1);
      });

      test("the idle sweep stops only idle servers that are not busy", async () => {
        __forTest.setIdleMs(1_000);
        const id = newId();
        const h = await ensureOpencodeServer(spec(id));
        const t0 = Date.now();
        noteOpencodeActivity(id, t0);
        expect(await opencodeIdleSweep(t0 + 999, () => false)).toEqual([]);
        expect(await opencodeIdleSweep(t0 + 5_000, () => true)).toEqual([]);
        expect(await opencodeIdleSweep(t0 + 5_000, () => { throw new Error("gate unavailable"); })).toEqual([]);
        expect(await checkOpencodeServerHealth(h)).toBe(true);
        // Fresh activity keeps it alive.
        noteOpencodeActivity(id, t0 + 5_000);
        expect(await opencodeIdleSweep(t0 + 5_500, () => false)).toEqual([]);

        expect(await opencodeIdleSweep(t0 + 6_000, (hid) => hid !== id)).toEqual([id]);
        expect(getOpencodeServer(id)).toBeNull();
        expect(existsSync(__forTest.statePath(id))).toBe(false);
        expect(existsSync(__forTest.logPath(id))).toBe(false);
        await waitFor(async () => !(await checkOpencodeServerHealth(h, 300)));
      });

      test("the default idle window is 30 minutes", () => {
        expect(OPENCODE_SERVER_IDLE_MS).toBe(30 * 60_000);
      });

      test("stop kills the server, removes its files, and is idempotent", async () => {
        const id = newId();
        const h = await ensureOpencodeServer(spec(id));
        await Promise.all([stopOpencodeServer(id), stopOpencodeServer(id)]);
        await stopOpencodeServer(id);
        await stopOpencodeServer(newId()); // unknown id
        expect(getOpencodeServer(id)).toBeNull();
        expect(existsSync(__forTest.statePath(id))).toBe(false);
        expect(existsSync(__forTest.logPath(id))).toBe(false);
        await waitFor(async () => !(await checkOpencodeServerHealth(h, 300)));
      });

      test("ensure after stop starts a new server", async () => {
        const id = newId();
        const a = await ensureOpencodeServer(spec(id));
        const stop = stopOpencodeServer(id);
        const b = await ensureOpencodeServer(spec(id)); // queued behind the stop
        await stop;
        expect(b.url).not.toBe(a.url);
        expect(await checkOpencodeServerHealth(b)).toBe(true);
      });

      test("a server that exits at start fails with the log tail and leaves nothing behind", async () => {
        const id = newId();
        let err: Error | undefined;
        await ensureOpencodeServer(spec(id, { STUB_MODE: "exit" })).catch((e) => { err = e as Error; });
        expect(err?.message).toContain("OpenCode server failed to start");
        expect(err?.message).toContain("boom: cannot open database");
        expect(getOpencodeServer(id)).toBeNull();
        expect(existsSync(__forTest.statePath(id))).toBe(false);
        // The next ensure retries cleanly.
        const h = await ensureOpencodeServer(spec(id));
        expect(await checkOpencodeServerHealth(h)).toBe(true);
      });

      test("the password is redacted from a failed start's error", async () => {
        const id = newId();
        let err: Error | undefined;
        await ensureOpencodeServer(spec(id, { STUB_MODE: "leak" })).catch((e) => { err = e as Error; });
        const pw = readFileSync(path.join(stubDir, "pw"), "utf8");
        expect(pw.length).toBeGreaterThan(20);
        expect(err?.message).toContain("failed to start");
        expect(err?.message).toContain("[redacted]");
        expect(err?.message).not.toContain(pw);
      });

      test("a server that never listens times out and is cleaned up", async () => {
        __forTest.setStartBudgetMs(800);
        const id = newId();
        let err: Error | undefined;
        await ensureOpencodeServer(spec(id, { STUB_MODE: "silent" })).catch((e) => { err = e as Error; });
        expect(err?.message).toContain("did not report a listening address");
        expect(getOpencodeServer(id)).toBeNull();
        expect(existsSync(__forTest.statePath(id))).toBe(false);
        // The server really died (not left for afterEach to reap).
        const pid = Number(readFileSync(path.join(stubDir, "pid"), "utf8"));
        expect(pid).toBeGreaterThan(1);
        await waitFor(() => !alive(pid));
        if (host === "host") expect(await __forTest.findServerHosts(id)).toEqual([]);
      });

      test.skipIf(host !== "host")("a server command that cannot start fails the start and leaves no host, file or state behind", async () => {
        const id = newId();
        let err: Error | undefined;
        await ensureOpencodeServer({ ...spec(id), bin: path.join(STUB_ROOT, "no-such-opencode") }).catch((e) => { err = e as Error; });
        expect(err?.message).toContain("OpenCode server failed to start");
        expect(getOpencodeServer(id)).toBeNull();
        expect(existsSync(__forTest.statePath(id))).toBe(false);
        expect(await __forTest.findServerHosts(id)).toEqual([]);
      });
    }

    if (runs("restart")) {
      describe("a server on a host survives a core restart", () => {
        test.skipIf(host !== "host")("adoption finds it again by the host id in its state file: same server, same host, nothing launched", async () => {
          const id = newId();
          const h = await ensureOpencodeServer(spec(id));
          const pid = await pidOf(h);
          __forTest.forget(); // the core is gone: nothing in memory
          const adopted = await adoptOpencodeServers();
          expect(adopted.map((a) => a.harnessId)).toEqual([id]);
          expect(adopted[0]).toMatchObject({ url: h.url, password: h.password, hostId: h.hostId });
          expect(alive(await pidOf(adopted[0]!))).toBe(true);
          expect(await pidOf(adopted[0]!)).toBe(pid);
          expect((await hostLiveness(liveDataDir, h.hostId!)).kind).toBe("alive");
          expect(launches()).toBe(1);
          // And the adopted server can be stopped through its host.
          expect(await stopOpencodeServer(id)).toBe(true);
          expect(alive(pid)).toBe(false);
        });

        test.skipIf(host !== "host")("a server whose host is gone is dead, and the next ensure replaces it", async () => {
          __forTest.setHealthCacheMs(0);
          const id = newId();
          const first = await ensureOpencodeServer(spec(id));
          process.kill(await pidOf(first), "SIGKILL");
          await waitFor(async () => (await hostLiveness(liveDataDir, first.hostId!)).kind === "dead", 20_000);
          __forTest.forget();
          expect(await adoptOpencodeServers()).toEqual([]);
          expect(existsSync(__forTest.statePath(id))).toBe(false);
          const second = await ensureOpencodeServer(spec(id));
          expect(second.hostId).not.toBe(first.hostId);
          expect(await checkOpencodeServerHealth(second)).toBe(true);
        });
      });

      describe("a server an earlier Agetor started in tmux is still accepted", () => {
        /** The state file an earlier Agetor wrote for a healthy server: a tmux session name and no host. */
        async function legacyServer(id: string): Promise<{ h: Handle; pid: number }> {
          const h = await ensureOpencodeServer(spec(id));
          const pid = await pidOf(h);
          const state = JSON.parse(readFileSync(__forTest.statePath(id), "utf8"));
          const { viaHost: _v, hostId: _h, hostPid: _p, ...rest } = state;
          writeFileSync(__forTest.statePath(id), JSON.stringify({ ...rest, tmuxSession: __forTest.sessionNameFor(id) }), { mode: 0o600 });
          __forTest.forget();
          return { h, pid };
        }

        test("it is adopted and handed out like any other, and reused by ensure", async () => {
          const id = newId();
          const { h } = await legacyServer(id);
          const adopted = await adoptOpencodeServers();
          expect(adopted.map((a) => a.harnessId)).toEqual([id]);
          expect(adopted[0]).toMatchObject({ url: h.url, password: h.password, tmuxSession: __forTest.sessionNameFor(id) });
          expect(adopted[0]!.hostId).toBeUndefined();
          expect((await ensureOpencodeServer(spec(id))).url).toBe(h.url);
          expect(launches()).toBe(1);
        });

        test("the idle sweep never signals it itself: the legacy follower ends it (by the log it holds open), and the record and state go once that is confirmed", async () => {
          const id = newId();
          const { h, pid } = await legacyServer(id);
          await adoptOpencodeServers();
          const asked: Array<{ harnessId: string; logPath: string }> = [];
          __forTest.setLegacyEnder(async (server) => {
            asked.push(server);
            return "ended";
          });
          __forTest.setIdleMs(0);
          expect(await opencodeIdleSweep(Date.now() + 1_000, () => false)).toEqual([id]);
          expect(asked).toEqual([{ harnessId: id, logPath: __forTest.logPath(id) }]); // `<dataDir>/opencode-servers/<safeId>.log`
          expect(alive(pid)).toBe(true); // this module signalled nothing: the follower (stood in for here) owns the end
          expect(existsSync(__forTest.statePath(id))).toBe(false);
          expect(getOpencodeServer(id)).toBeNull();
          expect(await checkOpencodeServerHealth(h)).toBe(true);
        });

        test("a process the follower could not verify is left alone: the server stays registered and its state stays for the next check", async () => {
          const id = newId();
          const { pid } = await legacyServer(id);
          await adoptOpencodeServers();
          __forTest.setLegacyEnder(async () => "left-alone");
          __forTest.setIdleMs(0);
          expect(await opencodeIdleSweep(Date.now() + 1_000, () => false)).toEqual([]);
          expect(alive(pid)).toBe(true);
          expect(existsSync(__forTest.statePath(id))).toBe(true);
          expect(getOpencodeServer(id)).not.toBeNull();
        });

        test("a busy legacy server is never ended, and a quit's synchronous stop leaves it alone", async () => {
          const id = newId();
          const { pid } = await legacyServer(id);
          await adoptOpencodeServers();
          let asked = 0;
          __forTest.setLegacyEnder(async () => {
            asked += 1;
            return "ended";
          });
          __forTest.setIdleMs(0);
          expect(await opencodeIdleSweep(Date.now() + 1_000, () => true)).toEqual([]); // something runs on it
          expect(stopIdleOpencodeServersSync(() => false)).toEqual([]);
          expect(asked).toBe(0);
          expect(alive(pid)).toBe(true);
          expect(existsSync(__forTest.statePath(id))).toBe(true);
        });

        test("a legacy session of any other name is planted: refused, and removed", async () => {
          const id = newId();
          await legacyServer(id);
          const state = JSON.parse(readFileSync(__forTest.statePath(id), "utf8"));
          writeFileSync(__forTest.statePath(id), JSON.stringify({ ...state, tmuxSession: "agetor-ocsrv-0000000-other" }), { mode: 0o600 });
          expect(await adoptOpencodeServers()).toEqual([]);
          expect(existsSync(__forTest.statePath(id))).toBe(false);
        });
      });

      describe("the mode-bit check of a state file is skipped on Windows (F24)", () => {
        test("stateFileModeOk: a Windows 0666 passes, a POSIX 0644 does not, 0600 always does", () => {
          expect(stateFileModeOk(0o100666, "win32")).toBe(true);
          expect(stateFileModeOk(0o100644, "linux")).toBe(false);
          expect(stateFileModeOk(0o100644, "darwin")).toBe(false);
          expect(stateFileModeOk(0o100600, "linux")).toBe(true);
          expect(stateFileModeOk(0o100600, "win32")).toBe(true);
        });

        test("a state file broader than 0600 is read when the platform says Windows, and refused otherwise", async () => {
          const id = newId();
          const h = await ensureOpencodeServer(spec(id));
          chmodSync(__forTest.statePath(id), 0o666);
          __forTest.setPlatform("win32");
          expect(__forTest.readStateFile(__forTest.statePath(id))).toMatchObject({ harnessId: id, url: h.url });
          __forTest.setPlatform(null);
          expect(__forTest.readStateFile(__forTest.statePath(id))).toBeNull();
        });
      });
    }
  });
}

  suite(host, process.platform === "win32");
  return { STUB_ROOT, setEnv, waitFor, __forTest, liveDataDir };
}
