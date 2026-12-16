// Test-only helpers for the Claude stub's tests (imported only from *.test.ts):
// start the stub as a real child, talk NDJSON to it, wait on what it prints.

import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Subprocess } from "bun";
import { childEnv, coreSpawn } from "../../core-spawn.ts";
import { claudeStubEnv, claudeStubPath, readStubLog, type ClaudeStubEnvOptions, type StubLogEntry } from "./index.ts";
import * as P from "./protocol.ts";

export type Msg = Record<string, unknown>;

export interface StubDirs {
  root: string;
  cwd: string;
  configDir: string;
  logFile: string;
}

/** A fresh working directory, config dir and log file under `root`. */
export function makeStubDirs(root: string, name: string): StubDirs {
  const dir = path.join(root, name);
  const cwd = path.join(dir, "work");
  const configDir = path.join(dir, "config");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  // The stub reports its cwd as the OS resolves it (/private/tmp, not /tmp on macOS), and the transcript path encodes that.
  return { root: dir, cwd: realpathSync(cwd), configDir, logFile: path.join(dir, "stub.log") };
}

export function makeRoot(prefix = "cstub-"): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

export const STREAM_ARGS = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--permission-prompt-tool=stdio"];

export interface StartOptions {
  args?: string[];
  env?: Partial<ClaudeStubEnvOptions>;
  extraEnv?: Record<string, string>;
}

/** The stub as a running child with parsed stdout lines. */
export class StubProc {
  readonly out: Msg[] = [];
  stderr = "";
  readonly exited: Promise<number>;
  private readonly proc: Subprocess<"pipe", "pipe", "pipe">;

  constructor(readonly dirs: StubDirs, opts: StartOptions = {}) {
    const env = childEnv({
      ...claudeStubEnv({ configDir: dirs.configDir, log: dirs.logFile, ...opts.env }),
      ...opts.extraEnv,
    });
    this.proc = coreSpawn([process.execPath, claudeStubPath(), ...(opts.args ?? STREAM_ARGS)], {
      cwd: dirs.cwd,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    }) as Subprocess<"pipe", "pipe", "pipe">;
    void this.readLines();
    void this.readErr();
    this.exited = this.proc.exited;
  }

  get pid(): number {
    return this.proc.pid;
  }

  private async readLines(): Promise<void> {
    const decoder = new TextDecoder();
    let buf = "";
    const reader = this.proc.stdout.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim()) this.out.push(JSON.parse(line) as Msg);
      }
    }
  }

  private async readErr(): Promise<void> {
    const decoder = new TextDecoder();
    const reader = this.proc.stderr.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      this.stderr += decoder.decode(value, { stream: true });
    }
  }

  send(msg: object): void {
    void this.proc.stdin.write(`${JSON.stringify(msg)}\n`);
    void (this.proc.stdin as { flush?: () => unknown }).flush?.();
  }

  user(text: string, opts: { uuid?: string; priority?: P.MessagePriority } = {}): string {
    const uuid = opts.uuid ?? crypto.randomUUID();
    this.send(P.userInput(text, { uuid, priority: opts.priority }));
    return uuid;
  }

  control(subtype: string, body: Record<string, unknown> = {}): string {
    const id = crypto.randomUUID();
    this.send(P.controlRequest(id, { subtype, ...body }));
    return id;
  }

  /** Send a control request and return the `response` of its control_response. */
  async request(subtype: string, body: Record<string, unknown> = {}): Promise<{ subtype: string; response?: Msg; error?: string }> {
    const id = this.control(subtype, body);
    const m = await this.until((o) => o.find((x) => x.type === "control_response" && (x.response as Msg).request_id === id));
    return m.response as { subtype: string; response?: Msg; error?: string };
  }

  closeStdin(): void {
    void this.proc.stdin.end();
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): void {
    this.proc.kill(signal);
  }

  /** Lines of one type (and subtype), in order. */
  of(type: string, subtype?: string): Msg[] {
    return this.out.filter((m) => m.type === type && (subtype === undefined || m.subtype === subtype));
  }

  results(): Msg[] {
    return this.of("result");
  }

  /** Wait until `find` returns something, then return it. */
  async until<T>(find: (out: Msg[]) => T | undefined | null | false, timeoutMs = 8000): Promise<T> {
    const start = Date.now();
    for (;;) {
      const hit = find(this.out);
      if (hit) return hit;
      if (Date.now() - start > timeoutMs) throw new Error(`timed out; stdout so far:\n${this.out.map((m) => JSON.stringify(m).slice(0, 200)).join("\n")}\nstderr: ${this.stderr}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  /** Wait for the n-th `result` line. */
  async result(n = 1): Promise<Msg> {
    return this.until((o) => o.filter((m) => m.type === "result")[n - 1]);
  }

  /** Wait for a `can_use_tool` request and return its control_request line. */
  async permissionRequest(toolName: string): Promise<Msg> {
    return this.until((o) => o.find((m) => m.type === "control_request" && (m.request as Msg).subtype === "can_use_tool" && (m.request as Msg).tool_name === toolName));
  }

  /** Answer a can_use_tool request. */
  answer(request: Msg, decision: P.PermissionDecision): void {
    this.send(P.permissionResponse(String(request.request_id), decision));
  }

  log(): StubLogEntry[] {
    return readStubLog(this.dirs.logFile);
  }

  /** Close stdin and wait for the exit. */
  async finish(): Promise<number> {
    this.closeStdin();
    return this.exited;
  }
}

/** True when nothing new arrives in `ms`. */
export async function quiet(stub: StubProc, ms = 300): Promise<boolean> {
  const before = stub.out.length;
  await new Promise((r) => setTimeout(r, ms));
  return stub.out.length === before;
}
