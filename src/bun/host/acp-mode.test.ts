// `acp` mode: what is recorded, what is never recorded, automatic permission replies and rule 6
// (docs/plans/agent-host-claude-sdk.md §3.1 rules 4 and 6, P7).

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { snapshotDisclaimSwitch } from "../test-disclaim-restore.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { snapshotTestEnv, rmTestRoot } from "../test-data-dir.ts";

// The hosts this file runs in-process set the process-wide disclaim switch.
const restoreDisclaimSwitch = snapshotDisclaimSwitch();

const ROOT = mkdtempSync(path.join(tmpdir(), "aacp-"));
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");

const { startHost } = await import("./main.ts");
const { TestClient, fakeAgentArgv, makeDataDir, makeLaunch, newId, readRecords, waitUntil, writeLaunchFile } = await import("./host-test-util.ts");
const { describeAnswer } = await import("./acp-mode.ts");

const dirs: string[] = [ROOT];
afterAll(() => {
  for (const d of dirs) {
    if (d === ROOT) rmTestRoot(ROOT, path.join(ROOT, "data"));
    else rmSync(d, { recursive: true, force: true });
  }
  restoreEnv();
});

const FAST = { stateCheckMs: 60_000, idlePollMs: 20, termWaitMs: 300, stdinCloseGraceMs: 400, pipeDrainMs: 300, exitFlushMs: 300 };

// Starting this in-process host and its agent can exceed Bun's 5 s default on
// Windows and loaded CI runners.
setDefaultTimeout(30_000);

type Rec = { k: string; line?: string; rpc?: unknown; method?: string; session?: string; outcome?: string; msg?: string; message?: string };

async function acpHost(over: Parameters<typeof makeLaunch>[1], agentArgs: string[] = [], cfg: Record<string, unknown> = {}) {
  const dd = makeDataDir("aa-");
  dirs.push(dd);
  const id = newId();
  const launch = makeLaunch(id, {
    mode: "acp",
    argv: fakeAgentArgv("acp", ...agentArgs),
    acp: { autoReply: { kind: "none" }, redact: [] },
    ...over,
  });
  writeLaunchFile(dd, launch);
  const host = await startHost({ dataDir: dd, id, config: { ...FAST, ...cfg } });
  return { dd, id, launch, host };
}

const rpc = (o: Record<string, unknown>) => JSON.stringify({ jsonrpc: "2.0", ...o });

describe("acp mode records", () => {
  // The file's first test pays for the first start of the fake agent: about 4 s on a Windows runner (the next test's
  // start takes about 1.3 s), so bun's default 5 s limit fails it on a slow run. Same limit as the slow test below.
  test("every inbound line is recorded in full; lines sent hold only id, method, session and outcome, never bodies", async () => {
    const { dd, id, launch, host } = await acpHost({});
    const c = await TestClient.connect(host.endpoint!);
    c.hello(launch.key);
    await c.waitRecord((r) => r.k === "launched");
    c.cmd("c1", "stdin-line", { line: rpc({ id: 1, method: "initialize", params: { clientCapabilities: { secret: "BODY-DO-NOT-LOG" } } }), msg: "q-init" });
    c.cmd("c2", "stdin-line", { line: rpc({ id: 2, method: "session/new", params: { cwd: "/x", sessionId: "s-1", prompt: "BODY-DO-NOT-LOG" } }) });
    c.cmd("c3", "stdin-line", { line: rpc({ id: 3, method: "session/prompt", params: { sessionId: "s1", prompt: [{ type: "text", text: "BODY-DO-NOT-LOG" }] } }), msg: "q-prompt" });
    await c.waitRecord((r) => r.k === "out" && (r as Rec).line!.includes('"id":3'));
    c.cmd("c4", "stdin-line", { line: rpc({ method: "session/cancel", params: { sessionId: "s1" } }) });
    await c.waitRecord((r) => r.k === "sent" && (r as Rec).method === "session/cancel");
    const recs = readRecords(dd, id) as unknown as Rec[];
    const sent = recs.filter((r) => r.k === "sent");
    expect(sent).toEqual([
      expect.objectContaining({ k: "sent", rpc: 1, method: "initialize", msg: "q-init" }),
      expect.objectContaining({ k: "sent", rpc: 2, method: "session/new", session: "s-1" }),
      expect.objectContaining({ k: "sent", rpc: 3, method: "session/prompt", session: "s1", msg: "q-prompt" }),
      expect.objectContaining({ k: "sent", method: "session/cancel", session: "s1" }),
    ]);
    // never a body, in any record
    expect(JSON.stringify(recs)).not.toContain("BODY-DO-NOT-LOG");
    expect(Object.keys(sent[0]!).sort()).toEqual(["at", "k", "method", "msg", "rpc", "seq"]);
    // the inbound lines are whole, in order
    const outs = recs.filter((r) => r.k === "out").map((r) => JSON.parse(r.line!) as { id?: number; method?: string });
    expect(outs.map((o) => o.id ?? o.method)).toEqual([1, 2, "session/update", 3]);
    c.close();
    await host.requestStop();
    await host.done;
  }, 30_000);

  test("every launch.acp.redact string is replaced before an inbound line is written, plain and JSON-escaped", async () => {
    const { dd, id, launch, host } = await acpHost({ acp: { autoReply: { kind: "none" }, redact: ["SECRET123", 'qu"ote'] } });
    const c = await TestClient.connect(host.endpoint!);
    c.hello(launch.key);
    await c.waitRecord((r) => r.k === "launched");
    c.cmd("c1", "stdin-line", { line: rpc({ id: 3, method: "session/prompt", params: { sessionId: "s1" } }) });
    await c.waitRecord((r) => r.k === "out" && (r as Rec).line!.includes('"id":3'));
    const text = JSON.stringify(readRecords(dd, id));
    expect(text).not.toContain("SECRET123");
    expect(text).toContain("token=[redacted] here");
    // and what the live connection saw is the same text
    expect(JSON.stringify(c.records())).not.toContain("SECRET123");
    c.close();
    await host.requestStop();
    await host.done;
  });

  test("a line that is not a JSON-RPC message is refused, not written to the agent, and recorded as an error", async () => {
    const { dd, id, launch, host } = await acpHost({});
    const c = await TestClient.connect(host.endpoint!);
    c.hello(launch.key);
    await c.waitRecord((r) => r.k === "launched");
    c.cmd("c1", "stdin-line", { line: "plain text, not rpc" });
    await c.waitRecord((r) => r.k === "err" && (r as Rec).line!.includes("not a JSON-RPC"));
    expect((readRecords(dd, id) as unknown as Rec[]).some((r) => r.k === "sent")).toBe(false);
    // commands this mode can't run are said so
    c.cmd("c2", "set-model", { value: "x" });
    await c.waitRecord((r) => r.k === "err" && (r as Rec).line!.includes("ignores the command set-model"));
    c.close();
    await host.requestStop();
    await host.done;
  });

  test("an answer the core sends is recorded with its outcome: selected:<id>, cancelled, form:<action>", () => {
    expect(describeAnswer({ id: 1, result: { outcome: { outcome: "selected", optionId: "opt-1" } } })).toBe("selected:opt-1");
    expect(describeAnswer({ id: 1, result: { outcome: { outcome: "cancelled" } } })).toBe("cancelled");
    expect(describeAnswer({ id: 1, result: { action: "accept", content: { a: 1 } } })).toBe("form:accept");
    expect(describeAnswer({ id: 1, error: { code: -32601 } })).toBe("error");
    expect(describeAnswer({ id: 1, result: { outcome: { outcome: "answered", answers: [] } } })).toBe("answered");
  });

  test("an answer line is recorded as a sent record with its request id and outcome", async () => {
    const { dd, id, launch, host } = await acpHost({});
    const c = await TestClient.connect(host.endpoint!);
    c.hello(launch.key);
    await c.waitRecord((r) => r.k === "launched");
    c.cmd("c1", "stdin-line", { line: rpc({ id: "perm9", result: { outcome: { outcome: "selected", optionId: "once" } } }), msg: "ans-1" });
    const rec = (await c.waitRecord((r) => r.k === "sent")) as unknown as Rec;
    expect(rec).toMatchObject({ rpc: "perm9", outcome: "selected:once", msg: "ans-1" });
    expect(rec.method).toBeUndefined();
    void dd;
    void id;
    c.close();
    await host.requestStop();
    await host.done;
  });
});

describe("automatic permission replies (P7)", () => {
  async function runPermission(autoReply: unknown) {
    const { dd, id, launch, host } = await acpHost({ acp: { autoReply: autoReply as never, redact: [] } }, ["perm"]);
    const c = await TestClient.connect(host.endpoint!);
    c.hello(launch.key);
    await c.waitRecord((r) => r.k === "launched");
    c.cmd("c1", "stdin-line", { line: rpc({ id: 3, method: "session/prompt", params: { sessionId: "s1" } }) });
    return { dd, id, c, host, launch };
  }

  test("fx full access: allow_once is chosen and recorded; the turn finishes with no core answering", async () => {
    const { dd, id, c, host } = await runPermission({ kind: "by-kind", prefer: ["allow_once", "allow_always"], fallbackToFirst: true });
    await c.waitRecord((r) => r.k === "out" && (r as Rec).line!.includes('"id":3'));
    const recs = readRecords(dd, id) as unknown as Rec[];
    expect(recs.find((r) => r.k === "sent" && r.rpc === "perm1")).toMatchObject({ outcome: "selected:once" });
    const echoed = recs.find((r) => r.k === "out" && r.line!.includes("permission:"));
    expect(JSON.parse(JSON.parse(echoed!.line!).params.text.slice("permission:".length))).toEqual({ outcome: { outcome: "selected", optionId: "once" } });
    // the request itself is in the log before the reply to it
    const ask = recs.findIndex((r) => r.k === "out" && r.line!.includes("session/request_permission"));
    const reply = recs.findIndex((r) => r.k === "sent" && r.rpc === "perm1");
    expect(ask).toBeGreaterThanOrEqual(0);
    expect(reply).toBeGreaterThan(ask);
    c.close();
    await host.requestStop();
    await host.done;
  });

  test("fx unknown mode: reject_once is chosen", async () => {
    const { dd, id, c, host } = await runPermission({ kind: "by-kind", prefer: ["reject_once", "reject_always"], fallbackToFirst: false });
    await c.waitRecord((r) => r.k === "out" && (r as Rec).line!.includes('"id":3'));
    expect((readRecords(dd, id) as unknown as Rec[]).find((r) => r.k === "sent" && r.rpc === "perm1")).toMatchObject({ outcome: "selected:rej" });
    c.close();
    await host.requestStop();
    await host.done;
  });

  test("Cursor: option allow-once whatever is offered", async () => {
    const { dd, id, c, host } = await runPermission({ kind: "fixed-option", optionId: "allow-once", cancelWhenStopped: true });
    await c.waitRecord((r) => r.k === "out" && (r as Rec).line!.includes('"id":3'));
    expect((readRecords(dd, id) as unknown as Rec[]).find((r) => r.k === "sent" && r.rpc === "perm1")).toMatchObject({ outcome: "selected:allow-once" });
    c.close();
    await host.requestStop();
    await host.done;
  });

  test("policy none leaves the request for the core: nothing is answered and the turn waits", async () => {
    const { dd, id, c, host } = await runPermission({ kind: "none" });
    await c.waitRecord((r) => r.k === "out" && (r as Rec).line!.includes("session/request_permission"));
    await new Promise((r) => setTimeout(r, 300));
    expect((readRecords(dd, id) as unknown as Rec[]).some((r) => r.k === "sent" && r.rpc === "perm1")).toBe(false);
    // the core answers it, the turn goes on
    c.cmd("c2", "stdin-line", { line: rpc({ id: "perm1", result: { outcome: { outcome: "selected", optionId: "always" } } }) });
    await c.waitRecord((r) => r.k === "out" && (r as Rec).line!.includes('"id":3'));
    c.close();
    await host.requestStop();
    await host.done;
  });

  test("a launch file with a policy this host doesn't know fails the launch", async () => {
    const { dd, id, host } = await acpHost({ acp: { autoReply: { kind: "whatever" } as never, redact: [] } });
    await host.done;
    expect((readRecords(dd, id) as unknown as Rec[]).map((r) => r.k)).toEqual(["fail"]);
  });
});

describe("rule 6: acp with no core connected", () => {
  for (const method of ["initialize", "session/new", "session/load"]) {
    test(`pending setup keeps the host busy during ${method} until a reply or Stop`, async () => {
      const { dd, id, launch, host } = await acpHost({
        acp: { autoReply: { kind: "none" }, redact: [], keepSetupAlive: true },
      }, ["slow-setup"], { acpNoCoreCloseMs: 150 });
      const c = await TestClient.connect(host.endpoint!);
      try {
        c.hello(launch.key);
        await c.waitRecord((r) => r.k === "launched");
        c.cmd("setup", "stdin-line", { line: rpc({ id: 1, method, params: {} }) });
        await c.waitRecord((r) => r.k === "sent" && (r as Rec).method === method);
        c.cmd("idle", "stop", { ifIdle: true });
        await waitUntil(() => c.acks().includes("idle"), 5_000, "idle check");
        c.close();
        await new Promise((r) => setTimeout(r, 700));
        expect(readRecords(dd, id).some((r) => r.k === "exit")).toBe(false);
        // The fake never replies to load. Stop must still work while it waits.
        if (method === "session/load") await host.requestStop();
        await host.done;
        if (method !== "session/load") expect(readRecords(dd, id).some((r) => r.k === "out")).toBe(true);
      } finally {
        c.close();
        await host.requestStop();
      }
    });
  }

  test("without keepSetupAlive a host still closes before its first prompt", async () => {
    const { launch, host } = await acpHost({}, [], { acpNoCoreCloseMs: 150 });
    const c = await TestClient.connect(host.endpoint!);
    try {
      c.hello(launch.key);
      await c.waitRecord((r) => r.k === "launched");
      c.cmd("setup", "stdin-line", { line: rpc({ id: 1, method: "session/load" }) });
      await c.waitRecord((r) => r.k === "sent" && (r as Rec).method === "session/load");
      c.close();
      await host.done;
    } finally {
      c.close();
      await host.requestStop();
    }
  });

  test("60 seconds (here 300 ms) after every prompt has a recorded reply, the agent is closed", async () => {
    const { dd, id, launch, host } = await acpHost({}, [], { acpNoCoreCloseMs: 300 });
    const c = await TestClient.connect(host.endpoint!);
    c.hello(launch.key);
    await c.waitRecord((r) => r.k === "launched");
    c.cmd("c1", "stdin-line", { line: rpc({ id: 3, method: "session/prompt", params: { sessionId: "s1" } }) });
    await c.waitRecord((r) => r.k === "out" && (r as Rec).line!.includes('"id":3'));
    c.close(); // the core goes away after the reply is recorded
    const t0 = Date.now();
    await host.done;
    const recs = readRecords(dd, id) as unknown as Rec[];
    expect(recs.at(-1)).toMatchObject({ k: "exit", code: 0 });
    expect(recs.some((r) => r.k === "fail")).toBe(false);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
  });

  test("with a prompt still unanswered the agent is never closed, however long the core is away", async () => {
    const { dd, id, launch, host } = await acpHost({}, ["delay=1500"], { acpNoCoreCloseMs: 200 });
    const c = await TestClient.connect(host.endpoint!);
    c.hello(launch.key);
    await c.waitRecord((r) => r.k === "launched");
    c.cmd("c1", "stdin-line", { line: rpc({ id: 3, method: "session/prompt", params: { sessionId: "s1" } }) });
    await c.waitRecord((r) => r.k === "sent" && (r as Rec).method === "session/prompt");
    c.close();
    await new Promise((r) => setTimeout(r, 900)); // 4x the close time, prompt still running
    expect((readRecords(dd, id) as unknown as Rec[]).some((r) => r.k === "exit")).toBe(false);
    const c2 = await TestClient.connect(host.endpoint!);
    c2.hello(launch.key, 0);
    await c2.waitRecord((r) => r.k === "out" && (r as Rec).line!.includes('"id":3'), 10_000);
    c2.close();
    await host.done; // and now the reply is recorded and no core is connected: it closes
    expect((readRecords(dd, id) as unknown as Rec[]).at(-1)).toMatchObject({ k: "exit" });
  });

  test("a core that connects again within the time keeps the agent", async () => {
    const { launch, host, dd, id } = await acpHost({}, [], { acpNoCoreCloseMs: 400 });
    await waitUntil(() => readRecords(dd, id).some((r) => r.k === "launched"), 10_000, "launched");
    const c = await TestClient.connect(host.endpoint!);
    c.hello(launch.key);
    await new Promise((r) => setTimeout(r, 900)); // longer than the close time, but a core is connected
    expect((readRecords(dd, id) as unknown as Rec[]).some((r) => r.k === "exit")).toBe(false);
    c.close();
    await host.done;
  });

  test("no prompt ever sent: the agent is closed after the time with no core, and no failure is recorded", async () => {
    const { dd, id, host } = await acpHost({}, [], { acpNoCoreCloseMs: 300 });
    await host.done;
    const recs = readRecords(dd, id) as unknown as Rec[];
    expect(recs.map((r) => r.k)).toEqual(["starting", "spawned", "launched", "exit"]);
    expect(recs.some((r) => r.k === "fail")).toBe(false);
  });
});

// S31: a secret a model quotes back arrives cut in two (or more) records, so no single line holds it whole.
describe("a secret split across output records", () => {
  const SECRET = "AIzaSyTEST-key-0123456789abcdef";
  const chunk = (text: string, kind = "agent_message_chunk") =>
    rpc({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: kind, content: { type: "text", text } } } });
  const textOf = (line: string): string => (JSON.parse(line) as { params: { update: { content: { text: string } } } }).params.update.content.text;

  /** Ordinary output that must reach the log byte for byte, spacing and escapes included. */
  const ORDINARY = [
    '{ "jsonrpc": "2.0",  "method": "session/update", "params": { "sessionId": "s1", "update": { "sessionUpdate": "plan", "entries": [] } } }',
    chunk(`Google keys start like ${SECRET.slice(0, 7)}`), // shorter than the least prefix that is hidden
    chunk("ea leaves and nothing else"),
    chunk("café \"quoted\" \\ back"),
  ];
  const SPLIT = [
    chunk(`one ${SECRET.slice(0, 16)}`),
    rpc({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "usage_update", used: 1, size: 2 } } }),
    chunk(`${SECRET.slice(16)} end.`),
    // three records
    chunk(`two ${SECRET.slice(0, 10)}`, "agent_thought_chunk"),
    chunk(SECRET.slice(10, 20), "agent_thought_chunk"),
    chunk(`${SECRET.slice(20)} end.`, "agent_thought_chunk"),
    // small pieces: hidden from the piece that makes eight characters on
    chunk(`three ${SECRET.slice(0, 5)}`),
    chunk(SECRET.slice(5, 12)),
    chunk(SECRET.slice(12, 18)),
    chunk(`${SECRET.slice(18)} end.`),
  ];
  const ERR = [`warning: key ${SECRET.slice(0, 12)}`, `${SECRET.slice(12)} was used`];

  async function printed(mode: "acp" | "oneshot" | "server"): Promise<{ out: string[]; err: string[] }> {
    const dd = makeDataDir("aa-");
    dirs.push(dd);
    const script = path.join(dd, "print.ts");
    writeFileSync(script, `process.stdout.write(${JSON.stringify([...ORDINARY, ...SPLIT].map((l) => `${l}\n`).join(""))});\nprocess.stderr.write(${JSON.stringify(ERR.map((l) => `${l}\n`).join(""))});\n`);
    const id = newId();
    writeLaunchFile(dd, makeLaunch(id, { mode, argv: [process.execPath, script], cwd: dd, acp: { autoReply: { kind: "none" }, redact: [SECRET] } }));
    const host = await startHost({ dataDir: dd, id, config: FAST });
    await host.done;
    const recs = readRecords(dd, id) as unknown as Rec[];
    return { out: recs.filter((r) => r.k === "out").map((r) => r.line!), err: recs.filter((r) => r.k === "err").map((r) => r.line!) };
  }

  for (const mode of ["acp", "oneshot", "server"] as const) {
    test(`${mode} mode: no part of it of eight characters or more reaches the log, and ordinary output is untouched`, async () => {
      const { out, err } = await printed(mode);
      expect(out.slice(0, ORDINARY.length)).toEqual(ORDINARY);
      const split = out.slice(ORDINARY.length);
      expect(split).toHaveLength(SPLIT.length);
      const log = [...split, ...err].join("\n");
      for (let from = 0; from + 8 <= SECRET.length; from++) expect(log).not.toContain(SECRET.slice(from, from + 8));
      expect(split[1]).toBe(SPLIT[1]!);
      // What a reader joins back: one marker where the secret was.
      expect(textOf(split[0]!) + textOf(split[2]!)).toBe("one [redacted] end.");
      expect([3, 4, 5].map((i) => textOf(split[i]!)).join("")).toBe("two [redacted] end.");
      expect([6, 7, 8, 9].map((i) => textOf(split[i]!)).join("")).toBe(`three ${SECRET.slice(0, 5)}[redacted] end.`);
      expect(err).toEqual(["warning: key [redacted]", " was used"]);
    }, 30_000);
  }
});

afterAll(() => restoreDisclaimSwitch());
