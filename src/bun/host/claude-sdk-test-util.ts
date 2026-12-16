// Test-only helpers for the `claude-sdk` mode's tests (imported only from *.test.ts): a real host, started in
// this process through `startHost`, driving the REAL Agent SDK against the Claude stub
// (src/bun/fixtures/claude/claude-stub.ts, markers documented in its header).

import { buildClaudeLaunch, type BuildClaudeLaunchInput } from "../claude-sdk-options.ts";
import { claudeStubEnv, claudeStubPath, readStubLog, stubIn, stubOut, transcriptPath, type ClaudeStubEnvOptions } from "../fixtures/claude/index.ts";
import { makeStubDirs, type StubDirs } from "../fixtures/claude/claude-stub-test-util.ts";
import { startHost, type RunningHost } from "./main.ts";
import { snapshotDisclaimSwitch } from "../test-disclaim-restore.ts";
import { TestClient, makeDataDir, makeLaunch, newId, readRecords, waitUntil, writeLaunchFile } from "./host-test-util.ts";
import type { ClaudeLaunch, HostLaunch, HostRecord } from "./protocol.ts";

/** Short clocks, so a test never waits for a production timer. */
export const FAST_HOST = { stateCheckMs: 60_000, idlePollMs: 20, termWaitMs: 300, stdinCloseGraceMs: 400, pipeDrainMs: 300, exitFlushMs: 300 };

export interface ClaudeCaseOptions {
  /** A folder under which the case's stub dirs are made. */
  root: string;
  name: string;
  mode?: string | null;
  claudeVersion?: string | null;
  session?: { id: string; resume: boolean };
  first?: { msg: string; text: string };
  stub?: Partial<ClaudeStubEnvOptions>;
  /** More variables in the launch environment. */
  envExtra?: Record<string, string>;
  build?: Partial<BuildClaudeLaunchInput>;
  claude?: Partial<ClaudeLaunch>;
  launch?: Partial<HostLaunch>;
  /** Reuse the stub dirs of an earlier case (a resume). */
  dirs?: StubDirs;
  dataDir?: string;
}

export interface ClaudeCase {
  dd: string;
  id: string;
  key: string;
  dirs: StubDirs;
  launch: HostLaunch;
  host: RunningHost;
  client: TestClient | null;
  sessionId: string;
  records(): HostRecord[];
  of<K extends HostRecord["k"]>(k: K): Array<Extract<HostRecord, { k: K }>>;
  /** The `err` records (the union member `out | err` cannot be picked by `of`). */
  errs(): Array<{ k: "err"; line: string }>;
  sdkEvents(ev: string): Array<Record<string, unknown>>;
  /** Send a command and wait for its ack. */
  send(type: string, extra?: Record<string, unknown>): Promise<string>;
  stubLog(): ReturnType<typeof readStubLog>;
  stubIn(): Array<Record<string, unknown>>;
  stubOut(): Array<Record<string, unknown>>;
  stop(): Promise<void>;
}

let counter = 0;

/** Start a `claude-sdk` host on the stub and connect a client to it. */
export async function startClaudeCase(o: ClaudeCaseOptions): Promise<ClaudeCase> {
  const dirs = o.dirs ?? makeStubDirs(o.root, `${o.name}-${(counter += 1)}`);
  const dd = o.dataDir ?? makeDataDir("cs-");
  const id = newId();
  const sessionId = o.session?.id ?? crypto.randomUUID();
  const claude = {
    ...buildClaudeLaunch({
      mode: o.mode ?? "ask",
      model: "claude-haiku-stub",
      effort: null,
      session: o.session ?? { id: sessionId, resume: false },
      configDir: dirs.configDir,
      claudeBin: claudeStubPath(),
      claudeVersion: o.claudeVersion === undefined ? "2.1.339" : o.claudeVersion,
      ...o.build,
    }),
    ...o.claude,
  };
  const launch = makeLaunch(id, {
    mode: "claude-sdk",
    argv: [claudeStubPath()],
    cwd: dirs.cwd,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...claudeStubEnv({ configDir: dirs.configDir, log: dirs.logFile, ...o.stub }), ...o.envExtra },
    claude,
    idleMs: null,
    ...(o.first ? { first: o.first } : {}),
    ...o.launch,
  });
  writeLaunchFile(dd, launch);
  // The host runs in this process and sets the process-wide disclaim switch: `stop` puts it back.
  const restoreDisclaimSwitch = snapshotDisclaimSwitch();
  const host = await startHost({ dataDir: dd, id, config: FAST_HOST });
  if (!host.endpoint) throw new Error("the host did not start");
  // a launch that fails at once has already stopped listening: the case then has no client, only the log
  const client = await TestClient.connect(host.endpoint).catch(() => null);
  client?.hello(launch.key);
  let n = 0;
  const kase: ClaudeCase = {
    dd,
    id,
    key: launch.key,
    dirs,
    launch,
    host,
    client,
    sessionId,
    // the log on disk: complete once the host is done, where the socket may still be delivering
    records: () => readRecords(dd, id),
    of: (k) => readRecords(dd, id).filter((r) => r.k === k) as never,
    errs: () => readRecords(dd, id).filter((r) => r.k === "err") as Array<{ k: "err"; line: string }>,
    sdkEvents: (ev) => readRecords(dd, id).flatMap((r) => (r.k === "sdk" && (r.ev as { ev: string }).ev === ev ? [r.ev as unknown as Record<string, unknown>] : [])),
    async send(type, extra = {}) {
      const cmdId = `c${(n += 1)}-${crypto.randomUUID().slice(0, 8)}`;
      if (!client) throw new Error("the host is not listening");
      client.cmd(cmdId, type, extra);
      await waitUntil(() => client.acks().includes(cmdId), 10_000, `the ack of ${type}`);
      return cmdId;
    },
    stubLog: () => readStubLog(dirs.logFile),
    stubIn: () => stubIn(readStubLog(dirs.logFile)),
    stubOut: () => stubOut(readStubLog(dirs.logFile)),
    async stop() {
      await host.requestStop();
      await host.done;
      client?.close();
      restoreDisclaimSwitch();
    },
  };
  return kase;
}

/** The pid of the stub `claude` a case started (its first `argv` log line). */
export function stubPid(c: ClaudeCase): number | null {
  const e = c.stubLog().find((x) => x.dir === "argv");
  return e && e.dir === "argv" ? e.pid : null;
}

export function transcriptFile(c: ClaudeCase, sessionId: string): string {
  return transcriptPath(c.dirs.cwd, sessionId, { CLAUDE_CONFIG_DIR: c.dirs.configDir });
}
