// Plan §7.8 and P21: no clock ends work that is still going on. This scans the Claude-on-a-host path for the two ways the
// terminal path broke that (T33 F-D): a timer of an hour or more, and a clock that settles, orphans or releases a run,
// a task or a background row because nothing was seen for a while.
//
// Source scans only: nothing is launched, so the data folders are pinned to a temp folder for the one import it needs.

import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import ts from "typescript";
import { rmTestRoot } from "./test-data-dir.ts";

const ROOT = mkdtempSync(path.join(tmpdir(), "ntl-"));
const SAVED = new Map(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"].map((k) => [k, process.env[k]]));
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");
afterAll(() => {
  for (const [k, v] of SAVED) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  // Never a plain recursive remove: the data folder stays when the process's one database was opened in it.
  rmTestRoot(ROOT, path.join(ROOT, "data"));
});

const HERE = import.meta.dir;
const HOUR_MS = 3_600_000;
/** A constant is a time when its name says so; byte limits (`MAX_FRAME_BYTES`) are not. */
const TIME_NAME = /(?:ms$|_ms_|timeout|delay|wait|interval|ttl|deadline|ceiling|grace|(?:^|_)age(?:_|$))/i;
/** The one long number on the path: it is the value that DISABLES Claude's own command limit (a timer's maximum, P21), not a clock Agetor runs. */
const ALLOWED_LONG = new Set(["claude-sdk-options.ts LONGEST_TIMER_MS"]);

/** The files of the path a Claude task takes on an agent host. */
function sdkPathFiles(): string[] {
  const own = ["claude-sdk-driver.ts", "claude-cards.ts", "claude-trust.ts", "claude-sdk-options.ts"];
  const host = readdirSync(path.join(HERE, "host")).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.includes("test-util")).map((f) => path.join("host", f));
  return [...own, ...host];
}

function source(file: string): ts.SourceFile {
  return ts.createSourceFile(file, readFileSync(path.join(HERE, file), "utf8"), ts.ScriptTarget.ES2022, true);
}

/** A numeric expression made of literals, `*`, `+`, `_` separators and constants declared in the same file; null when it is not one. */
function evalNumber(node: ts.Expression, consts: Map<string, number>): number | null {
  if (ts.isNumericLiteral(node)) return Number(node.text.replace(/_/g, ""));
  if (ts.isParenthesizedExpression(node)) return evalNumber(node.expression, consts);
  if (ts.isIdentifier(node)) return consts.get(node.text) ?? null;
  if (ts.isBinaryExpression(node)) {
    const a = evalNumber(node.left, consts);
    const b = evalNumber(node.right, consts);
    if (a === null || b === null) return null;
    if (node.operatorToken.kind === ts.SyntaxKind.AsteriskToken) return a * b;
    if (node.operatorToken.kind === ts.SyntaxKind.PlusToken) return a + b;
    if (node.operatorToken.kind === ts.SyntaxKind.MinusToken) return a - b;
  }
  return null;
}

function constantsOf(sf: ts.SourceFile): Map<string, number> {
  const consts = new Map<string, number>();
  const visit = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const v = evalNumber(n.initializer, consts);
      if (v !== null) consts.set(n.name.text, v);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return consts;
}

interface Timer {
  file: string;
  line: number;
  fn: string;
  ms: number | null;
}

function timersIn(file: string): Timer[] {
  const sf = source(file);
  const consts = constantsOf(sf);
  const out: Timer[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const callee = n.expression.getText(sf);
      const fn = /(?:^|\.)(setTimeout|setInterval)$/.exec(callee)?.[1] ?? (callee === "Bun.sleep" ? "Bun.sleep" : null);
      const delay = fn === "Bun.sleep" ? n.arguments[0] : n.arguments[1];
      if (fn && delay) {
        out.push({ file, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, fn, ms: evalNumber(delay, consts) });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

test("Rovo waits for ACP setup and turn replies without arming a deadline", () => {
  expect(timersIn("rovo-acp.ts")).toEqual([]);
});

describe("no clock of an hour or more on the host path", () => {
  test("no timer there is armed for an hour or longer, and no numeric constant of an hour or more is declared", () => {
    const longTimers: string[] = [];
    const longConstants: string[] = [];
    for (const file of sdkPathFiles()) {
      for (const t of timersIn(file)) if (t.ms !== null && t.ms >= HOUR_MS) longTimers.push(`${t.file}:${t.line} ${t.fn}(${t.ms})`);
      const sf = source(file);
      for (const [name, value] of constantsOf(sf)) {
        if (value < HOUR_MS || !TIME_NAME.test(name) || ALLOWED_LONG.has(`${file} ${name}`)) continue;
        longConstants.push(`${file} ${name} = ${value}`);
      }
    }
    expect(longTimers).toEqual([]);
    expect(longConstants).toEqual([]);
  });

  test("every time in claudeLimits is under an hour, except the one that switches Claude's own command limit off", async () => {
    const { claudeLimits } = await import("./claude-sdk-options.ts");
    const long = Object.entries(claudeLimits).filter(([k, v]) => typeof v === "number" && /Ms$/.test(k) && v >= HOUR_MS && k !== "commandLimitMs");
    expect(long).toEqual([]);
    expect(claudeLimits.commandLimitMs).toBe(2147483647); // the timer maximum: the limit is off, not raised to a long one
  });

  test("the scan sees a long timer, a computed one and a long constant (a positive control)", () => {
    const sf = ts.createSourceFile("x.ts", "const H = 60 * 60 * 1000;\nsetTimeout(() => {}, H);\nsetInterval(f, 5_000);", ts.ScriptTarget.ES2022, true);
    const consts = constantsOf(sf);
    expect(consts.get("H")).toBe(HOUR_MS);
    const calls: Array<number | null> = [];
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && /^(setTimeout|setInterval)$/.test(n.expression.getText(sf))) calls.push(evalNumber(n.arguments[1]!, consts));
      ts.forEachChild(n, visit);
    };
    visit(sf);
    expect(calls).toEqual([HOUR_MS, 5000]);
  });
});

describe("no clock that ends working work", () => {
  /** Every timer of claude-sdk-driver.ts, with what it is for. A new one fails this test until it is listed here with its reason. */
  const DRIVER_TIMERS: Array<{ ms: number | null; why: string }> = [
    { ms: null, why: "the wait for the host's own result of a command (claudeLimits.commandResultMs, 10 s): the answer is 'unconfirmed', nothing is ended" },
    { ms: 2_000, why: "the stability wait (RECONNECT_STABLE_NOTICE_MS) before emitting 'reconnected to the agent host' to clear the banner after a reconnect; it ends no work" },
    { ms: 100, why: "polls for the transcript file to appear: no deadline, it ends only when the file is there or the session is disposed" },
    { ms: 15_000, why: "how long a caller waits for a host's answer to one prompt (sendTimeoutMs) before it returns with the message still waiting: the command stays with the client, which sends it again after every reconnect; the host and the run are not touched" },
    { ms: null, why: "awaitStoppedAgent (S53): the pause between two looks for the agent of a gone host before a stopped run settles; it waits without end and only keeps a run open longer, it ends no work" },
    { ms: null, why: "stopAndConfirm's wait (its own argument, 5 s) for the host to exit after Stop: the run already ended" },
    { ms: null, why: "askAgainLater (S79): the pause (0.5 s doubling to 30 s) before a live host is asked again about a message whose read failed; it ends nothing, the message stays queued until the host answers or ends" },
    { ms: 250, why: "settleLater (a stopped run's settlement): the first pause (doubling to 10 s) before a stopped run's messages are put away again after a failed database write; it tries without end and only keeps that run open longer, it ends no work" },
    { ms: 100, why: "awaitDeadHostReplays: the pause between two looks at a dead host's replay that boot waits for before the routes open; a replay that is moving is waited for without end, one that has not moved for 20 s is let go of (it ends no work, boot goes on)" },
    { ms: 100, why: "cleanupHostFilesWhenDead: the pause between two looks at whether an exited host's process is gone (its own waitMs bounds the loop; it deletes files, it ends no work)" },
  ];

  test("the driver's timers are exactly the listed ones, none longer than a minute", () => {
    const found = timersIn("claude-sdk-driver.ts").filter((t) => t.fn !== "Bun.sleep");
    expect(found.map((t) => t.ms)).toEqual(DRIVER_TIMERS.map((t) => t.ms));
    for (const t of found) expect(t.ms === null || t.ms <= 60_000).toBe(true);
  });

  test("the timers of the SDK paths in claude-session-tailer.ts and orchestrator.ts are the listed ones, none that ends a turn on a host", () => {
    // tailer: the only long timer is the continuation watchdog; it is armed for a terminal session and never for a host (the
    // runtime test below proves it). Here: nothing else of the tailer is as long.
    const tailer = timersIn("claude-session-tailer.ts");
    expect(tailer.filter((t) => t.ms !== null && t.ms >= 60_000).map((t) => t.ms)).toEqual([600_000]); // the continuation watchdog, and only that
    // orchestrator: the timers inside the functions of the SDK path
    const sf = source("orchestrator.ts");
    const inside = new Map<string, number[]>();
    const SDK_FUNCTIONS = new Set(["retryHeldHostAttach", "taskHostIsDead", "relaunchSdkRun", "relaunchSdkRunInClaim", "claudeTrustGrantFor", "applyLiveSettingsOnHost", "maybeReleaseHeldTask", "pullBackParkedTask", "failSdkRunStart", "sendSdkTurn", "pumpSdkQueueOnce"]);
    const consts = constantsOf(sf);
    const visit = (n: ts.Node, fn: string | null): void => {
      const here = ts.isFunctionDeclaration(n) && n.name && SDK_FUNCTIONS.has(n.name.text) ? n.name.text : fn;
      if (ts.isCallExpression(n) && here !== null) {
        const callee = n.expression.getText(sf);
        if (/(?:^|\.)(setTimeout|setInterval)$/.test(callee) && n.arguments[1]) {
          const list = inside.get(here) ?? [];
          list.push(evalNumber(n.arguments[1], consts) ?? -1);
          inside.set(here, list);
        }
      }
      ts.forEachChild(n, (c) => visit(c, here));
    };
    visit(sf, null);
    // `retryHeldHostAttach` pauses by a table (its largest step is 30 s); `relaunchSdkRun` polls 25 ms for a start claim, bounded by its own 5 s
    expect([...inside.entries()].sort()).toEqual([["relaunchSdkRun", [25]], ["retryHeldHostAttach", [-1]]]);
    const steps = /const HELD_HOST_RETRY_STEPS_MS = \[([^\]]+)\]/.exec(readFileSync(path.join(HERE, "orchestrator.ts"), "utf8"))?.[1]?.split(",").map((x) => Number(x.trim().replace(/_/g, "")));
    expect(steps && Math.max(...steps)).toBeLessThanOrEqual(60_000);
  });

  // The watcher's clocks (a quiet period, a bg-shell ceiling, a monitor ceiling) are off for a task a host serves: proved at
  // runtime by "no ceiling settles a shell of a task an agent host serves" in claude-subagents-bgshell.test.ts (three hours of
  // silence, with the terminal path as the positive control). The hold of such a task is decided by the host's list: proved by
  // the F-D tests of claude-sdk-driver-holds.test.ts (a held card stays Running across a restart and is released only by the host's
  // list; the predicate of `setSdkOwnedTaskPredicate` is the one the orchestrator injected).

  test("the host never ends itself while it has work: its idle exit asks isBusy, which counts tasks, wake-ups, questions and a running turn", () => {
    const main = readFileSync(path.join(HERE, "host", "main.ts"), "utf8");
    expect(main).toMatch(/isBusy\(\)/);
    const mode = readFileSync(path.join(HERE, "host", "claude-sdk-mode.ts"), "utf8");
    const busy = mode.slice(mode.indexOf("isBusy(): boolean {"), mode.indexOf("async stop(): Promise<void> {"));
    for (const part of ["this.asks.size > 0", 'this.state !== "idle"', "this.outstanding.size > 0", "live", "this.wakeups.ids.length > 0"]) expect(busy).toContain(part);
  });
});

describe("no clock ends a turn that is open on a host (runtime: every long timer fires)", () => {
  /**
   * A clock that never advances on its own: every `setTimeout` of a minute or more is kept, not scheduled, and `fireLong()`
   * runs them all at once, as a very long wait would. Shorter timers run as usual.
   */
  function withLongTimersHeld<T>(body: (held: Array<{ cb: () => void; ms: number }>) => Promise<T> | T): Promise<T> {
    const real = globalThis.setTimeout;
    const held: Array<{ cb: () => void; ms: number }> = [];
    (globalThis as { setTimeout: unknown }).setTimeout = ((cb: () => void, ms?: number, ...rest: unknown[]) => {
      if (typeof ms === "number" && ms >= 60_000) {
        held.push({ cb, ms });
        return { unref() {}, ref() {}, hasRef: () => false } as unknown as ReturnType<typeof setTimeout>;
      }
      return real(cb, ms, ...rest);
    }) as typeof setTimeout;
    return Promise.resolve()
      .then(() => body(held))
      .finally(() => {
        (globalThis as { setTimeout: unknown }).setTimeout = real;
      });
  }

  const notification = (id: string): string =>
    JSON.stringify({ type: "queue-operation", operation: "enqueue", content: `<task-notification><task-id>${id}</task-id><summary>done</summary></task-notification>` }) + "\n";

  async function openContinuation(kind: "sdk-host" | "other"): Promise<{ chunks: string[]; slotStillOpen: () => boolean; held: Array<{ cb: () => void; ms: number }>; cleanup: () => void }> {
    const tailer = await import("./claude-session-tailer.ts");
    const dir = mkdtempSync(path.join(ROOT, "tail-"));
    const jsonlPath = path.join(dir, "s.jsonl");
    writeFileSync(jsonlPath, "");
    const backend = { ...tailer.DETACHED_BACKEND, kind };
    const state = tailer.makeTailerState({ taskId: `ntl-${kind}`, jsonlPath, backend });
    const chunks: string[] = [];
    const prevMs = tailer.setContinuationWatchdogMs(null); // the real default, 10 minutes
    const prevFactory = tailer.setContinuationRunFactory(() => ({ onChunk: (_s, d) => void chunks.push(d), onAdopted: () => {} }));
    const held: Array<{ cb: () => void; ms: number }> = [];
    const heldRef = held;
    await withLongTimersHeld(async (h) => {
      appendFileSync(jsonlPath, notification(`t-${kind}`));
      tailer.dispatchLine(state, notification(`t-${kind}`).trim());
      heldRef.push(...h);
    });
    return {
      chunks,
      slotStillOpen: () => state.turnQueue.length === 1,
      held,
      cleanup: () => {
        tailer.clearContinuationWatchdog(state);
        tailer.setContinuationRunFactory(prevFactory);
        tailer.setContinuationWatchdogMs(prevMs);
      },
    };
  }

  test("positive control: on a terminal session the adopted turn arms a 10-minute watchdog, and firing it settles the run (that clock exists)", async () => {
    const o = await openContinuation("other");
    try {
      expect(o.held.map((h) => h.ms)).toEqual([600_000]);
      expect(o.slotStillOpen()).toBe(true);
      for (const h of o.held) h.cb();
      expect(o.chunks.join("\n")).toContain("no continuation followed the background task");
    } finally {
      o.cleanup();
    }
  });

  test("on an agent host the same adopted turn arms no long timer at all, and nothing a clock fires ends it: the host's `turn` record does", async () => {
    const o = await openContinuation("sdk-host");
    try {
      expect(o.held).toEqual([]);
      expect(o.slotStillOpen()).toBe(true);
      for (const h of o.held) h.cb();
      expect(o.chunks.join("\n")).not.toContain("no continuation followed the background task");
      expect(o.slotStillOpen()).toBe(true);
    } finally {
      o.cleanup();
    }
  });
});
