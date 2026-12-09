// Plan §7.8 and P21: no clock ends work that is still going on. This scans the Claude-on-a-host path for the two ways the
// terminal path broke that (T33 F-D): a timer of an hour or more, and a clock that settles, orphans or releases a run,
// a task or a background row because nothing was seen for a while.
//
// Source scans only: nothing is launched, so the data folders are pinned to a temp folder for the one import it needs.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import ts from "typescript";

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
  rmSync(ROOT, { recursive: true, force: true });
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
    { ms: 100, why: "polls for the transcript file to appear: no deadline, it ends only when the file is there or the session is disposed" },
    { ms: 15_000, why: "the wait for a host's answer to one command (sendTimeoutMs): the command fails, the run is not touched" },
    { ms: null, why: "stopAndConfirm's wait (its own argument, 5 s) for the host to exit after Stop: the run already ended" },
    { ms: 100, why: "a short retry pause between two launch attempts of the same host" },
  ];

  test("the driver's timers are exactly the listed ones, none longer than a minute", () => {
    const found = timersIn("claude-sdk-driver.ts").filter((t) => t.fn !== "Bun.sleep");
    expect(found.map((t) => t.ms)).toEqual(DRIVER_TIMERS.map((t) => t.ms));
    for (const t of found) expect(t.ms === null || t.ms <= 60_000).toBe(true);
  });

  test("the transcript watcher's quiet-period and ceiling clocks do nothing for a task a host serves", () => {
    const text = readFileSync(path.join(HERE, "claude-subagents.ts"), "utf8");
    for (const fn of ["checkStale", "checkBgShellCeiling", "checkMonitorCeiling"]) {
      const at = text.indexOf(`async function ${fn}(now: number)`);
      expect(at).toBeGreaterThan(0);
      const body = text.slice(at, at + 400);
      expect(body).toContain("if (sdkOwned(taskId)) return;");
    }
  });

  test("the hold of a task on a host is decided by the host's list: the orchestrator passes it to every hold check", () => {
    const text = readFileSync(path.join(HERE, "orchestrator.ts"), "utf8");
    expect(text).toContain("setSdkOwnedTaskPredicate((taskId) => sdkDriverEnabled() && sdkHoldOf(taskId) !== null)");
    expect(text).toContain("function hostHoldOf(");
    // the hold check, the release and the settle path all read the host's answer
    expect((text.match(/hostHoldOf\(/g) ?? []).length).toBeGreaterThanOrEqual(4);
  });

  test("the host never ends itself while it has work: its idle exit asks isBusy, which counts tasks, wake-ups, questions and a running turn", () => {
    const main = readFileSync(path.join(HERE, "host", "main.ts"), "utf8");
    expect(main).toMatch(/isBusy\(\)/);
    const mode = readFileSync(path.join(HERE, "host", "claude-sdk-mode.ts"), "utf8");
    const busy = mode.slice(mode.indexOf("isBusy(): boolean {"), mode.indexOf("async stop(): Promise<void> {"));
    for (const part of ["this.asks.size > 0", 'this.state !== "idle"', "this.outstanding.size > 0", "live", "this.wakeups.ids.length > 0"]) expect(busy).toContain(part);
  });
});
