// POSIX-only test suite (shell/process stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { rejectionMessage } from "./rejection-test-util.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestDataDir } from "./test-data-dir.ts";

/* ────────────────────────────────────────────────────────────────────────── *
 * docs/plans/claude-enter-to-confirm-prompts.md (defect 4, owner D11), on an agent host (T60).
 * `spawnAgent`'s claude branch is the single launch path for start, follow-up, swap and retry. A resume of a transcript
 * that does not exist starts fresh under the SAME id (`--session-id <id>`) and says so, because claude exits 1 on
 * `--resume <unknown id>`. A run records its session id when the host reports that the session started, never before.
 * Real launcher, real detached host, the T24 `claude` stub: no terminal.
 * ────────────────────────────────────────────────────────────────────────── */

const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "agetor-claude-session-fresh-")));
const savedEnv = new Map(["AGETOR_DATA_DIR", "HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_CLAUDE_BIN", "AGETOR_CLAUDE_DRIVER", "CLAUDE_STUB_LOG", "AGETOR_CLAUDE_ARGS"].map((k) => [k, process.env[k]]));
const DATA = path.join(ROOT, "data");
const CONFIG = path.join(ROOT, "claude-config");
const STUB_LOG = path.join(ROOT, "stub.log");
mkdirSync(DATA, { recursive: true });
mkdirSync(CONFIG, { recursive: true });
mkdirSync(path.join(ROOT, "home"), { recursive: true });
mkdirSync(path.join(ROOT, "codex"), { recursive: true });
process.env.AGETOR_DATA_DIR = DATA;
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = CONFIG;
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.CLAUDE_STUB_LOG = STUB_LOG;
delete process.env.AGETOR_CLAUDE_DRIVER;
process.env.AGETOR_CLAUDE_ARGS = "";
const { claudeStubPath, readStubLog } = await import("./fixtures/claude/index.ts");
process.env.AGETOR_CLAUDE_BIN = claudeStubPath();

const { spawnAgent, resolveClaudeResume } = await import("./agents.ts");
const { ensureClaudeTrust } = await import("./claude-trust.ts");
const { jsonlPathFor } = await import("./claude-session-path.ts");
const { trust } = await import("./db.ts");
const { dataDir: DATA_USED } = await import("./db-path.ts");
const driver = await import("./claude-sdk-driver.ts");
const registry = await import("./host/registry.ts");
const { snapshotHarnessState } = await import("./test-harness-state.ts");
const restoreHarnesses = snapshotHarnessState();
driver.__setHostEnvForTest({ AGETOR_HOST_STATE_CHECK_MS: "600000", AGETOR_HOST_TERM_WAIT_MS: "500", AGETOR_HOST_PIPE_DRAIN_MS: "500", AGETOR_HOST_EXIT_FLUSH_MS: "500" });

const hostsStarted: string[] = [];
if (!AGETOR_WINDOWS_SKIP) afterAll(async () => {
  driver.__disposeSdkDriverForTest();
  for (const id of await registry.listHosts(DATA_USED).then((l) => l.map((h) => h.id)).catch(() => [] as string[])) {
    await registry.stopHost(DATA_USED, id, { force: true }).catch(() => undefined);
  }
  restoreHarnesses();
  for (const [k, v] of savedEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const removed = rmTestDataDir(DATA_USED);
  if (removed) rmSync(ROOT, { recursive: true, force: true });
  void hostsStarted;
});

const HARNESS = { id: "claude-code", kind: "claude-code", label: "Claude Code", isBuiltin: true, home: null, bin: null, env: {}, enabled: true } as never;

interface Launch {
  taskId: string;
  argv: string[];
  chunks: Array<{ stream: string; data: string }>;
  stamped: Array<{ id: string; jsonlExistedThen: boolean }>;
  jsonl: (id: string) => string;
}

/** Start a run through `spawnAgent` on a host with the stub, in a folder Claude is already trusted in (the grant is minted by the trust module). */
async function launch(o: { resumeSessionId?: string | null; writeJsonlFor?: string }): Promise<Launch> {
  const taskId = randomUUID();
  const runId = randomUUID();
  const cwd = realpathSync(mkdtempSync(path.join(ROOT, "cwd-")));
  trust.add([cwd], "test");
  const configDir = CONFIG;
  const jsonl = (id: string) => jsonlPathFor(cwd, id, configDir);
  if (o.writeJsonlFor) {
    mkdirSync(path.dirname(jsonl(o.writeJsonlFor)), { recursive: true });
    writeFileSync(jsonl(o.writeJsonlFor), "");
  }
  const granted = await ensureClaudeTrust({ taskId, runId, repositories: [], workdir: cwd });
  if (granted.kind !== "granted") throw new Error(`expected a trust grant, got ${granted.kind}`);
  const chunks: Array<{ stream: string; data: string }> = [];
  const stamped: Array<{ id: string; jsonlExistedThen: boolean }> = [];
  const before = launches().length;
  const agent = await spawnAgent({
    taskId,
    runId,
    harness: { ...(HARNESS as object), home: configDir } as never,
    prompt: "hello",
    cwd,
    trustGrant: granted.grant,
    messageId: randomUUID(),
    onChunk: (stream, data) => { chunks.push({ stream, data }); },
    onSessionId: (id) => stamped.push({ id, jsonlExistedThen: existsSync(jsonl(id)) }),
    opts: { mode: null, model: "sonnet", effort: "high", resumeSessionId: o.resumeSessionId ?? null },
  });
  agent.done.catch(() => {});
  driver.beginSdkAgent(agent); // what the orchestrator's `attachDoneHandler` does: the host's log is read from here
  const end = Date.now() + 20_000;
  while (launches().length === before && Date.now() < end) await Bun.sleep(25);
  const argv = launches().at(-1)?.argv ?? [];
  return { taskId, argv, chunks, stamped, jsonl };
}

/** The stream sessions the stub was started as (`claude --version` probes log an argv line too). */
function launches(): Array<{ pid: number; argv: string[] }> {
  return readStubLog(STUB_LOG).flatMap((e) => (e.dir === "argv" && e.argv.includes("--input-format") ? [{ pid: e.pid, argv: e.argv }] : []));
}

/** The value of `--name=value` (the SDK writes its flags that way). */
function flag(argv: string[], name: string): string | null {
  const hit = argv.find((a) => a.startsWith(`${name}=`));
  return hit ? hit.slice(name.length + 1) : null;
}

const has = (argv: string[], name: string): boolean => argv.some((a) => a === name || a.startsWith(`${name}=`));

describe.skipIf(AGETOR_WINDOWS_SKIP)("resolveClaudeResume (pure)", () => {
  const newId = () => "new-id";
  test.skipIf(AGETOR_WINDOWS_SKIP)("no prior id: a fresh session under a new id", () => {
    expect(resolveClaudeResume({ resumeSessionId: null, jsonlExists: () => true, newId })).toEqual({ sessionId: "new-id", resume: false, status: null });
  });
  test.skipIf(AGETOR_WINDOWS_SKIP)("a prior id whose file exists: resume it", () => {
    expect(resolveClaudeResume({ resumeSessionId: "abc12345-x", jsonlExists: () => true, newId })).toEqual({ sessionId: "abc12345-x", resume: true, status: null });
  });
  test.skipIf(AGETOR_WINDOWS_SKIP)("a prior id whose file is missing: fresh under the SAME id, and say so", () => {
    const r = resolveClaudeResume({ resumeSessionId: "abc12345-x", jsonlExists: () => false, newId });
    expect(r.sessionId).toBe("abc12345-x");
    expect(r.resume).toBe(false);
    expect(r.status).toBe("no saved claude conversation abc12345… — starting fresh under the same id");
  });
  test.skipIf(AGETOR_WINDOWS_SKIP)("the file check only runs when there is an id to resume", () => {
    let calls = 0;
    resolveClaudeResume({ resumeSessionId: null, jsonlExists: () => { calls++; return true; }, newId });
    expect(calls).toBe(0);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("spawnAgent claude branch on an agent host — session id timing and the resume check", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a fresh run starts the agent under a new id, and the id is recorded once, when the host reports the session", async () => {
    const l = await launch({});
    expect(flag(l.argv, "--session-id")).toMatch(/^[0-9a-f-]{36}$/);
    expect(has(l.argv, "--resume")).toBe(false);
    const sessionId = flag(l.argv, "--session-id")!;
    const end = Date.now() + 20_000;
    while (l.stamped.length === 0 && Date.now() < end) await Bun.sleep(25);
    expect(l.stamped.map((s) => s.id)).toEqual([sessionId]);
    expect(l.chunks.some((c) => c.data.includes("no saved claude conversation"))).toBe(false);
  }, 60_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("resume of an id whose file exists → --resume <id>, no status line", async () => {
    const id = randomUUID();
    const l = await launch({ resumeSessionId: id, writeJsonlFor: id });
    expect(flag(l.argv, "--resume")).toBe(id);
    expect(has(l.argv, "--session-id")).toBe(false);
    expect(l.chunks.some((c) => c.data.includes("no saved claude conversation"))).toBe(false);
  }, 60_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("resume of an id whose file is MISSING (a row an older build stamped) → fresh under the same id, with the status line", async () => {
    const id = randomUUID();
    const l = await launch({ resumeSessionId: id });
    expect(flag(l.argv, "--session-id")).toBe(id);
    expect(has(l.argv, "--resume")).toBe(false);
    expect(l.chunks.some((c) => c.stream === "status" && c.data === `no saved claude conversation ${id.slice(0, 8)}… — starting fresh under the same id`)).toBe(true);
  }, 60_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("a launch without a grant the trust module minted is refused before any host starts", async () => {
    const before = launches().length;
    const taskId = randomUUID();
    expect(await rejectionMessage(spawnAgent({
      taskId,
      runId: randomUUID(),
      harness: { ...(HARNESS as object), home: CONFIG } as never,
      prompt: "hello",
      cwd: ROOT,
      onChunk: () => {},
      opts: { mode: null, model: "sonnet", effort: "high" },
    }))).toContain("Claude was not given trust");
    await Bun.sleep(300);
    expect(launches().length).toBe(before);
  }, 30_000);
});
