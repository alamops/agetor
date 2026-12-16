import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

// T62 / §7.3: every Claude launch (first run, follow-up, swap, retry, relaunch at boot) passes `ensureClaudeTrust`. The
// guarantee is structural, so this pins the structure: one funnel in the orchestrator that mints the grant, and a host
// launch that refuses to start without one. The runtime behaviour of the card is claude-sdk-driver-{holds,boot}.test.ts (T42) and
// claude-trust.it.test.ts.

const read = (f: string): string => readFileSync(path.join(import.meta.dir, f), "utf8");
const code = (s: string): string => s.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");

describe("no Claude launch without the trust check", () => {
  const orchestrator = code(read("orchestrator.ts"));
  const agents = code(read("agents.ts"));
  const driver = code(read("claude-sdk-driver.ts"));

  test("the orchestrator's launches of any agent go through spawnAgentOrFail, which asks for the grant before spawnAgent for a Claude harness", () => {
    const funnel = orchestrator.slice(orchestrator.indexOf("async function spawnAgentOrFail("));
    const body = funnel.slice(0, funnel.indexOf("\n}\n"));
    expect(body).toMatch(/args\.harness\.kind === "claude-code"[^]*spawnArgs\.trustGrant = await claudeTrustGrantFor\([^]*return \{ agent: await spawnAgent\(spawnArgs\) \}/);
    // the grant is asked for before a fake driver is the only exception
    expect(body).toMatch(/AGETOR_CLAUDE_DRIVER !== "fake"/);
  });

  test("the one other direct spawnAgent call is the relaunch (`relaunchRun`), which is for harnesses that are not Claude", () => {
    const calls = [...orchestrator.matchAll(/\bawait spawnAgent\(/g)];
    expect(calls.length).toBe(2);
    const relaunch = orchestrator.slice(orchestrator.indexOf("async function relaunchRun("));
    expect(relaunch.slice(0, relaunch.indexOf("\n}\n"))).toMatch(/harness\.kind !== kind\) return null/);
    // and Claude can't take that path anyway: its launch asserts the grant
    expect(agents).toMatch(/async function spawnClaudeOnHost\([^]*assertClaudeTrustGrant\(trustGrant/);
  });

  test("spawnClaudeSdk is called only by spawnClaudeOnHost, and refuses to start without a grant before it touches a host", () => {
    expect([...agents.matchAll(/\bspawnClaudeSdk\(/g)].length).toBe(1);
    const start = driver.indexOf("export async function spawnClaudeSdk(");
    const body = driver.slice(start, start + 600);
    expect(body).toMatch(/assertClaudeTrustGrant\(a\.trustGrant/);
  });

  test("the auto-trust setting is gone from the server: nothing reads its key", () => {
    for (const file of ["orchestrator.ts", "server.ts", "agents.ts", "claude-trust.ts"]) {
      expect(code(read(file)), file).not.toMatch(/claude_auto_trust|CLAUDE_AUTO_TRUST|autoTrustDirectories\b.*=/);
    }
  });
});
