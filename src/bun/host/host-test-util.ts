// Test-only helpers for the host's tests (imported only from *.test.ts).

import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { childEnv, coreSpawn } from "../core-spawn.ts";
import { readHostLog } from "./log.ts";
import { ensureHostsDir, hostPaths, newHostId } from "./paths.ts";
import {
  HOST_PROTOCOL,
  encodeCoreMessage,
  parseEndpoint,
  type Endpoint,
  type HostLaunch,
  type HostRecord,
  type HostState,
} from "./protocol.ts";

export const FAKE_AGENT = path.join(import.meta.dir, "fixtures", "fake-agent.ts");

/** A short data dir (so the socket path stays under the limit) with `hosts/` made. */
export function makeDataDir(prefix = "ah-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  ensureHostsDir(dir);
  return dir;
}

export function fakeAgentArgv(...args: string[]): string[] {
  return [process.execPath, FAKE_AGENT, ...args];
}

export function makeLaunch(id: string, over: Partial<HostLaunch> = {}): HostLaunch {
  return {
    v: 1,
    id,
    key: `key-${"k".repeat(24)}`,
    mode: "oneshot",
    taskId: "task-1",
    runId: "run-1",
    argv: fakeAgentArgv("oneshot", "0"),
    cwd: process.cwd(),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/" },
    disclaim: { on: false, bin: null },
    driver: { v: 1 },
    idleMs: null,
    ...over,
  };
}

export function writeLaunchFile(dataDir: string, launch: HostLaunch, mode = 0o600): string {
  const file = hostPaths(dataDir, launch.id).launch;
  writeFileSync(file, JSON.stringify(launch), { mode });
  chmodSync(file, mode);
  return file;
}

export function newId(): string {
  return newHostId();
}

export function readRecords(dataDir: string, id: string): HostRecord[] {
  return readHostLog(hostPaths(dataDir, id).log).records;
}

export async function waitUntil<T>(fn: () => T | undefined | null | false, ms = 15_000, what = "condition"): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

export function readState(dataDir: string, id: string): HostState {
  return JSON.parse(readFileSync(hostPaths(dataDir, id).state, "utf8")) as HostState;
}

type Msg = Record<string, unknown> & { t: string };

/** A socket client speaking the host protocol; keeps every message it received. */
export class TestClient {
  readonly messages: Msg[] = [];
  closed = false;
  private socket!: Bun.Socket<undefined>;
  private buf: Buffer[] = [];

  static async connect(endpoint: Endpoint | string): Promise<TestClient> {
    const ep = typeof endpoint === "string" ? parseEndpoint(endpoint) : endpoint;
    if (!ep) throw new Error(`bad endpoint ${String(endpoint)}`);
    const c = new TestClient();
    const handlers: Bun.SocketHandler<undefined> = {
      data(_s, data) {
        c.onData(data);
      },
      drain() {
        c.flush();
      },
      close() {
        c.closed = true;
      },
      error() {
        c.closed = true;
      },
    };
    c.socket = ep.kind === "unix"
      ? await Bun.connect({ unix: ep.path, socket: handlers })
      : await Bun.connect({ hostname: ep.host, port: ep.port, socket: handlers });
    return c;
  }

  private onData(data: Buffer): void {
    let start = 0;
    while (start < data.length) {
      const nl = data.indexOf(0x0a, start);
      if (nl < 0) {
        this.buf.push(Buffer.from(data.subarray(start)));
        return;
      }
      const line = Buffer.concat([...this.buf, data.subarray(start, nl)]).toString("utf8");
      this.buf = [];
      if (line) this.messages.push(JSON.parse(line) as Msg);
      start = nl + 1;
    }
  }

  private out: Buffer[] = [];

  /** Write what the socket takes; the rest goes on `drain`. */
  flush(): void {
    while (this.out.length > 0 && !this.closed) {
      const head = this.out[0]!;
      const n = this.socket.write(head);
      if (n < 0) return;
      if (n < head.length) {
        this.out[0] = head.subarray(n);
        return;
      }
      this.out.shift();
    }
  }

  sendRaw(text: string): void {
    this.out.push(Buffer.from(text));
    this.flush();
  }

  send(obj: Record<string, unknown>): void {
    this.sendRaw(`${JSON.stringify(obj)}\n`);
  }

  hello(key: string, afterSeq = 0, v = HOST_PROTOCOL): void {
    this.sendRaw(encodeCoreMessage({ t: "hello", v, key, afterSeq }));
  }

  cmd(id: string, type: string, extra: Record<string, unknown> = {}): void {
    this.send({ t: "cmd", id, type, ...extra });
  }

  records(): HostRecord[] {
    return this.messages.filter((m) => m.t === "record").map((m) => m.rec as HostRecord);
  }

  acks(): string[] {
    return this.messages.filter((m) => m.t === "ack").map((m) => m.id as string);
  }

  async waitRecord(pred: (r: HostRecord) => boolean, ms = 15_000, what = "a record"): Promise<HostRecord> {
    return waitUntil(() => this.records().find(pred), ms, what);
  }

  close(): void {
    this.socket.end();
  }
}

export const HOST_MAIN = path.join(import.meta.dir, "main.ts");

/** Start `main.ts` as a detached child through coreSpawn, the way a launcher would. Returns its pid. */
export function startHostProcess(dataDir: string, id: string, env: Record<string, string> = {}): { pid: number; exited: Promise<number | null> } {
  const proc = coreSpawn([process.execPath, HOST_MAIN, "--data-dir", dataDir, "--id", id], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    detached: true,
    cwd: dataDir,
    env: childEnv({ AGETOR_HOST_TMP_BASE: dataDir, ...env }),
  });
  return { pid: proc.pid, exited: proc.exited };
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Resident set size of a pid in MB, or 0 when it can't be read. Windows reads the working set, its resident size. */
export async function rssMb(pid: number): Promise<number> {
  const argv =
    process.platform === "win32"
      ? ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${Math.trunc(pid)}).WorkingSet64`]
      : ["/bin/ps", "-o", "rss=", "-p", String(pid)];
  const proc = coreSpawn(argv, { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
  const text = await new Response(proc.stdout as ReadableStream<Uint8Array>).text();
  await proc.exited;
  const n = Number(text.trim());
  if (!Number.isFinite(n) || text.trim() === "") return 0;
  return process.platform === "win32" ? n / (1024 * 1024) : n / 1024;
}

/** A process that only waits (`seconds`), started the same way on every platform: the running bun, no `/bin/sleep`. */
export function sleeperArgv(seconds: number): string[] {
  return [process.execPath, "-e", `setTimeout(() => {}, ${Math.trunc(seconds * 1000)})`];
}

/** `cat` on every platform: the running bun copies its stdin to its stdout (Windows has no `/bin/cat`). */
export function catArgv(): string[] {
  return [process.execPath, "-e", "process.stdin.pipe(process.stdout)"];
}

/**
 * Run `fn` with `process.platform` read as a POSIX one, on a Windows run only (elsewhere it just runs). For tests
 * that check the POSIX signal path (SIGTERM, then SIGKILL) of `endVerified` through a fake `ProcessTable`: the path is chosen
 * from `process.platform`, so on Windows they would test the Windows path with POSIX expectations. The Windows path has its own
 * tests, which pin "win32" the same way (process-tree.test.ts, S32). Nothing real is signalled either way: the table is a fake.
 */
export async function onPosixPlatform<T>(fn: () => Promise<T>): Promise<T> {
  if (process.platform !== "win32") return fn();
  const real = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, "platform", real);
  }
}

