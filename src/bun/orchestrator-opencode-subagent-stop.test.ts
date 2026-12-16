// N14: what a refused Stop of one OpenCode subagent leaves behind. `stopOpencodeSubagent` notes the child as stopped by
// agetor BEFORE the interrupt (the parent's "cancelled" wake must read as the tail of that Stop); a Stop the server did not
// take must not leave that note for 24 h. The real server manager and HTTP client against the fake OpenCode server.

const WINDOWS_SKIP = process.platform === "win32";

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

setDefaultTimeout(60_000);

// db.ts captures AGETOR_DATA_DIR at first import: top level, before any import of it.
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-oc-substop-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;

const savedEnv: Record<string, string | undefined> = {};
function setEnv(k: string, v: string | undefined): void {
  if (!(k in savedEnv)) savedEnv[k] = process.env[k];
  if (v === undefined) delete process.env[k];
  else process.env[k] = v;
}

const STUB_BIN = path.resolve(import.meta.dir, "fixtures/opencode/stub-opencode.sh");
const WORKDIR = path.join(DATA_DIR, "work");
mkdirSync(WORKDIR, { recursive: true });
const HARNESS_IDS = ["opencode-n14", "opencode-n14-slow", "opencode-n14-held"];
/** Longer than the client's interrupt timeout (3 s), so the call goes unanswered and the interrupt is still acted on. */
const SLOW_INTERRUPT_MS = "3600";

let db: typeof import("./db.ts");
let orch: typeof import("./orchestrator.ts");
let serverMod: typeof import("./opencode-server.ts");
let hubMod: typeof import("./opencode-hub.ts");
let http: typeof import("./opencode-http.ts");
let subagentsMod: typeof import("./opencode-subagents.ts");
let restoreHarnesses: (() => void) | undefined;

// Only the rows this file adds are dropped at the end: a blanket delete hides what earlier files left, or exposes it, by order (N34).
let dropNewTasks: (() => void) | undefined;
beforeAll(async () => {
  dropNewTasks = (await import("./test-data-dir.ts")).snapshotTestTasks((await import("./db.ts")).db);
});

if (!WINDOWS_SKIP) beforeAll(async () => {
  setEnv("AGETOR_OPENCODE_DRIVER", undefined);
  setEnv("AGETOR_OPENCODE_TRANSPORT", undefined);
  setEnv("AGETOR_OPENCODE_SERVER_HOST", "direct");
  db = await import("./db.ts");
  restoreHarnesses = (await import("./test-harness-state.ts")).snapshotHarnessState();
  orch = await import("./orchestrator.ts");
  serverMod = await import("./opencode-server.ts");
  hubMod = await import("./opencode-hub.ts");
  http = await import("./opencode-http.ts");
  subagentsMod = await import("./opencode-subagents.ts");
  for (const id of HARNESS_IDS) {
    db.harnesses.insert({ id, kind: "opencode", label: id, bin: STUB_BIN });
    db.harnesses.setEnabled(id, true);
  }
});

if (!WINDOWS_SKIP) afterAll(async () => {
  hubMod.closeOpencodeHub();
  for (const id of HARNESS_IDS) await serverMod.stopOpencodeServer(id).catch(() => {});
  serverMod.__forTest.reapDirect();
  serverMod.__forTest.forget();
  restoreHarnesses?.();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const { rmTestDataDir } = await import("./test-data-dir.ts");
  rmTestDataDir(DATA_DIR);
});

/** A running server of `harnessId`, a task on it, and a client. */
async function setup(harnessId: string, env: Record<string, string> = {}) {
  const handle = await serverMod.ensureOpencodeServer({
    harnessId,
    bin: STUB_BIN,
    env: { PATH: process.env.PATH ?? "", HOME: DATA_DIR, FAKE_OC_BUN: process.execPath, FAKE_OC_SPEED: "0.1", ...env },
    cwd: WORKDIR,
  });
  const client = http.createOpencodeClient({ url: handle.url, password: handle.password });
  const created = await orch.createTask({ title: "t", prompt: "p", agent: harnessId, workdir: WORKDIR, isolation: "none", taskType: "task" });
  if ("error" in created) throw new Error(created.error);
  return { client, taskId: created.task.id };
}

/** The subagent row of a child session, written as the server driver writes it. */
async function childRow(taskId: string, childSessionId: string): Promise<string> {
  const agent = db.tasks.get(taskId)!.agent;
  const runId = crypto.randomUUID();
  db.runs.insert({ id: runId, taskId, agent, status: "succeeded", startedAt: Date.now(), endedAt: Date.now(), exitCode: 0, pid: null } as never);
  await subagentsMod.registerOpencodeChildSession({ taskId, runId, parentSessionId: "ses_parent", childSessionId, depth: 1 });
  return subagentsMod.opencodeSubagentId(childSessionId);
}

/** A session the server knows and is executing nothing in: an interrupt answers `{interrupted: false}`. */
async function idleSession(client: Awaited<ReturnType<typeof setup>>["client"]): Promise<string> {
  const session = (await client.createSession({ directory: WORKDIR, title: "child" })) as { id: string };
  return session.id;
}

describe.skipIf(WINDOWS_SKIP)("a refused Stop of one OpenCode subagent", () => {
  test("502 (the server refuses the interrupt) leaves no stopped-by-agetor note", async () => {
    const { taskId } = await setup("opencode-n14");
    const child = `ses_unknown${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const res = await orch.stopSubagent(taskId, await childRow(taskId, child));
    expect(res).toMatchObject({ ok: false, status: 502 });
    expect(await subagentsMod.wasOpencodeChildStoppedByAgetor(child)).toBe(false);
  });

  test("409 (nothing executing there) leaves no note", async () => {
    const { taskId, client } = await setup("opencode-n14");
    const child = await idleSession(client);
    const res = await orch.stopSubagent(taskId, await childRow(taskId, child));
    expect(res).toMatchObject({ ok: false, status: 409 });
    expect(await subagentsMod.wasOpencodeChildStoppedByAgetor(child)).toBe(false);
  });

  test("a second press while the first one's interrupt is still out, both refused, leaves no note", async () => {
    const { taskId, client } = await setup("opencode-n14-held", { FAKE_OC_INTERRUPT_DELAY_MS: "1000" });
    const child = await idleSession(client);
    const row = await childRow(taskId, child);
    const first = orch.stopSubagent(taskId, row);
    // The race: press B reads "was it noted before?" after A's note landed, and would take it for an earlier Stop's.
    for (let i = 0; i < 200 && !(await subagentsMod.wasOpencodeChildStoppedByAgetor(child)); i++) await Bun.sleep(5);
    expect(await subagentsMod.wasOpencodeChildStoppedByAgetor(child)).toBe(true);
    const second = orch.stopSubagent(taskId, row);
    for (const res of await Promise.all([first, second])) expect(res).toMatchObject({ ok: false, status: 409 });
    expect(await subagentsMod.wasOpencodeChildStoppedByAgetor(child)).toBe(false);
  });

  test("a note another path makes while this Stop withdraws its own survives (S65)", async () => {
    const { taskId, client } = await setup("opencode-n14");
    const child = await idleSession(client);
    // The database call every repository method goes through.
    const rpc = (await import("./db-rpc.ts")).getDbRpc() as unknown as { call: (module: string, method: string, args: unknown[]) => Promise<unknown> };
    const call = rpc.call.bind(rpc);
    // A Stop of the whole run, or a delete, noting the same child: placed after the withdraw's read, or right before its one write.
    let made = false;
    const otherPath = async (): Promise<void> => {
      if (made) return;
      made = true;
      await call("opencodeStoppedChildren", "note", [child, taskId, Date.now() + 1_000, 0]);
    };
    rpc.call = async (module, method, args) => {
      if (module === "opencodeStoppedChildren" && method === "withdraw") await otherPath();
      const result = await call(module, method, args);
      if (module === "opencodeStoppedChildren" && method === "stoppedAt" && result !== null) await otherPath();
      return result;
    };
    try {
      expect(await orch.stopSubagent(taskId, await childRow(taskId, child))).toMatchObject({ ok: false, status: 409 });
    } finally {
      rpc.call = call;
    }
    expect(made).toBe(true);
    expect(await subagentsMod.wasOpencodeChildStoppedByAgetor(child)).toBe(true);
  });

  test("an answer that cannot be read keeps the note: the server may have taken the interrupt (N29)", async () => {
    const { taskId, client } = await setup("opencode-n14");
    const child = await idleSession(client);
    const row = await childRow(taskId, child);
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      return url.includes(`/${child}/interrupt`) ? new Response("not json", { status: 200 }) : realFetch(input, init);
    }) as typeof fetch;
    try {
      expect(await orch.stopSubagent(taskId, row)).toMatchObject({ ok: false, status: 502 });
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(await subagentsMod.wasOpencodeChildStoppedByAgetor(child)).toBe(true);
  });

  test("a refused second Stop keeps the note an earlier one made", async () => {
    const { taskId, client } = await setup("opencode-n14");
    const child = await idleSession(client);
    // What a Stop that was taken leaves behind, a moment before the row settles.
    await subagentsMod.noteOpencodeChildStoppedByAgetor({ taskId, childSessionId: child }, Date.now() - 1_000);
    const res = await orch.stopSubagent(taskId, await childRow(taskId, child));
    expect(res).toMatchObject({ ok: false, status: 409 });
    expect(await subagentsMod.wasOpencodeChildStoppedByAgetor(child)).toBe(true);
  });

  test("an interrupt the server never answered keeps the note: it may still land", async () => {
    const { taskId, client } = await setup("opencode-n14-slow", { FAKE_OC_INTERRUPT_DELAY_MS: SLOW_INTERRUPT_MS });
    const child = await idleSession(client);
    const res = await orch.stopSubagent(taskId, await childRow(taskId, child));
    expect(res).toMatchObject({ ok: false, status: 502 });
    expect(await subagentsMod.wasOpencodeChildStoppedByAgetor(child)).toBe(true);
  });
});

// A `running` row left here is read by the files after this one (boot reconcile, the daemon's idle check).
afterAll(() => dropNewTasks?.());
