// Test-only helper (imported only from legacy-tmux/*.test.ts): a process table that lives in memory, so a test
// shows the follower exactly the processes it wants, and records every signal sent.

import type { ProcInfo, ProcessTable } from "../host/process-tree.ts";
import type { ProcessDeps, SocketIdentity } from "./processes.ts";

export const T0 = "2026-12-08T09:00:00Z";
export const OUR_SOCKET: SocketIdentity = { name: "agetor-test", path: null };

export class FakeProcs {
  procs: ProcInfo[] = [];
  readonly signals: Array<{ pid: number; signal: string }> = [];
  /** Every pid a signal was sent to dies at once (a well-behaved process). Off: nothing ever dies. */
  dies = true;
  /** Runs right before a `listSync` snapshot is taken (a process appearing between a check and a signal). */
  beforeListSync: (() => void) | null = null;
  listFails = false;

  add(pid: number, ppid: number, cmd: string, start = T0): ProcInfo {
    const p: ProcInfo = { pid, ppid, start, cmd };
    this.procs.push(p);
    return p;
  }

  remove(pid: number): void {
    this.procs = this.procs.filter((p) => p.pid !== pid);
  }

  signalled(pid: number): boolean {
    return this.signals.some((s) => s.pid === pid);
  }

  table(): ProcessTable {
    return {
      read: async (pid) => (this.listFails ? "lookup-failed" : this.procs.find((p) => p.pid === pid) ?? null),
      list: async () => (this.listFails ? "lookup-failed" : this.procs.map((p) => ({ ...p }))),
      listSync: () => {
        this.beforeListSync?.();
        this.beforeListSync = null;
        return this.listFails ? "lookup-failed" : this.procs.map((p) => ({ ...p }));
      },
      signal: (pid, signal) => {
        this.signals.push({ pid, signal });
        if (this.dies) this.remove(pid);
      },
      killTree: async (pid) => {
        this.signals.push({ pid, signal: "taskkill" });
        if (this.dies) this.remove(pid);
      },
    };
  }

  deps(holders: number[] | "lookup-failed" = [], extra: Partial<ProcessDeps> = {}): ProcessDeps {
    return {
      table: this.table(),
      identity: OUR_SOCKET,
      platform: "darwin",
      openFiles: async () => (holders === "lookup-failed" ? "lookup-failed" : new Set(holders)),
      termWaitMs: 50,
      sleep: async () => undefined,
      ...extra,
    };
  }
}
