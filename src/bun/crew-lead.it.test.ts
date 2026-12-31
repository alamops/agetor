// POSIX-only test suite (shell/process stubs, POSIX paths or permissions).
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

/**
 * The orchestrator of a project (docs/architecture/crew-lead.md) through the
 * real launcher and a real detached host, on the Claude stub: what it may use,
 * what it may read, what the user is asked to trust, and what it keeps between
 * messages.
 */
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestDataDir, snapshotTestEnv } from "./test-data-dir.ts";

setDefaultTimeout(90_000);

const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "agetor-crew-lead-it-")));
const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_CLAUDE_BIN", "AGETOR_CLAUDE_DRIVER", "AGETOR_CLAUDE_ARGS", "CLAUDE_STUB_LOG", "AGETOR_HOST_STATE_CHECK_MS", "AGETOR_CODEX_BIN", "AGETOR_CODEX_DRIVER", "ONESHOT_STUB_LOG", "ONESHOT_STUB_STATE_DIR"]);
const dir = (name: string): string => {
  const d = path.join(ROOT, name);
  mkdirSync(d);
  return d;
};
for (const name of ["data", "home", "claude", "codex"]) dir(name);
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.CLAUDE_STUB_LOG = path.join(ROOT, "stub.log");
process.env.AGETOR_CLAUDE_ARGS = "";
process.env.AGETOR_HOST_STATE_CHECK_MS = "600000";
process.env.ONESHOT_STUB_LOG = path.join(ROOT, "codex.log");
process.env.ONESHOT_STUB_STATE_DIR = dir("codex-state");
delete process.env.AGETOR_CLAUDE_DRIVER;
delete process.env.AGETOR_CODEX_DRIVER;
writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, ".claude.json"), "{}");
const { claudeStubPath, readStubLog } = await import("./fixtures/claude/index.ts");
process.env.AGETOR_CLAUDE_BIN = claudeStubPath();
const { writeOneshotShim } = await import("./fixtures/oneshot/index.ts");
process.env.AGETOR_CODEX_BIN = writeOneshotShim(dir("bin"), "codex");

const { op } = await import("./db-async.ts");
const { harnesses, projects, runs, tasks, trust, db } = await import("./db.ts");
const { dataDir } = await import("./db-path.ts");
const orch = await import("./orchestrator.ts");
const { LEAD_MCP_SERVER } = await import("./pipeline-mcp-registration.ts");
const { messageLead, openLead, deleteCrew, followCrewChange } = await import("./crew/lead.ts");
const { __setSessionCharsForTest } = await import("./crew/session.ts");
const restoreHarnesses = (await import("./test-harness-state.ts")).snapshotHarnessState();
const { sdkHoldOf } = await import("./claude-sdk-driver.ts");
const registry = await import("./host/registry.ts");
const interactions = await import("./interactions.ts");
const { trustCardId } = await import("./claude-cards.ts");

afterAll(async () => {
  for (const h of await registry.listHosts(dataDir).catch(() => [])) await registry.stopHost(dataDir, h.id, { force: true }).catch(() => undefined);
  db.run(`DELETE FROM crews`);
  db.run(`DELETE FROM projects`);
  restoreHarnesses();
  restoreEnv();
  rmTestDataDir(process.env.AGETOR_DATA_DIR ?? "");
});

async function until(what: string, check: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 1_500; i++) {
    if (await check()) return;
    await Bun.sleep(20);
  }
  throw new Error(`never happened: ${what}`);
}

/** A run is settled a moment before its session says that it rests, and a session at work is not restarted. */
const rests = (taskId: string): Promise<void> =>
  until("the session rests", () => {
    const hold = sdkHoldOf(taskId);
    return hold === null || (hold.known && !hold.holding && !hold.turnRunning);
  });

/** The sessions that were started, without the runs of `claude` that only ask it for its models. */
const launches = (): string[][] =>
  readStubLog(process.env.CLAUDE_STUB_LOG!).flatMap((e) => (e.dir === "argv" && "argv" in e && (e.argv as string[]).includes("--mcp-config") ? [e.argv as string[]] : []));
/** Every value of a flag, written `--flag value` or `--flag=value`. */
const valuesOf = (argv: string[], flag: string): string[] =>
  argv.flatMap((a, i) => (a === flag ? [argv[i + 1]!] : a.startsWith(`${flag}=`) ? [a.slice(flag.length + 1)] : []));
const valueOf = (argv: string[], flag: string): string | undefined => valuesOf(argv, flag)[0];

async function crewOn(folders: string[]) {
  for (const f of folders) projects.upsert(f, path.basename(f));
  const made = await op("crew.create", [{ name: `p-${folders.length}-${Date.now()}`, folders: folders.map((p) => ({ path: p, base: null })) }]);
  if (!made.ok) throw new Error(made.error);
  return made.crew;
}

test.skipIf(AGETOR_WINDOWS_SKIP)("Claude leads with tools that only read, in the project's folders, once the user trusts them", async () => {
  const shop = dir("shop");
  const crew = await crewOn([shop]);
  const sent = await messageLead(crew.id, { text: "hello" });
  if (!sent.ok) throw new Error(sent.error);
  // The card names the project's folder, not the empty one the session works in.
  await until("the trust card", () => interactions.findTmuxPromptById(trustCardId(sent.runId)) !== null);
  const card = interactions.findTmuxPromptById(trustCardId(sent.runId))!;
  expect(card.paneText).toContain(shop);
  expect(card.paneText).not.toContain(path.join("crews", crew.id));
  expect(launches()).toHaveLength(0);
  expect(await orch.answerTrustCard(trustCardId(sent.runId), { key: "1" })).toEqual({ ok: true });
  await until("the first turn ends", () => runs.get(sent.runId)?.status === "succeeded");

  const [argv] = launches();
  expect(valueOf(argv!, "--tools")).toBe("Read,Grep,Glob,ToolSearch");
  expect(valueOf(argv!, "--permission-mode")).toBe("default");
  expect(valueOf(argv!, "--add-dir")).toBe(shop);
  // The servers of the user's own Claude settings load too.
  expect(argv).not.toContain("--strict-mcp-config");
  expect(argv).not.toContain("--chrome");
  const config = JSON.parse(readFileSync(valueOf(argv!, "--mcp-config")!, "utf8")) as { mcpServers: Record<string, { url: string; alwaysLoad?: boolean }> };
  expect(Object.keys(config.mcpServers)).toEqual(["project_tools"]);
  expect(config.mcpServers.project_tools!.alwaysLoad).toBe(true);
  expect(config.mcpServers.project_tools!.url).toEndWith(`/mcp/project/${sent.taskId}`);
  expect(valueOf(argv!, "--allowedTools")).toBe(LEAD_MCP_SERVER.tools.map((t) => `mcp__project_tools__${t}`).join(","));
  expect(valueOf(argv!, "--session-id")).toBe(runs.get(sent.runId)!.claudeSessionId!);

  // The next message goes into the same session: nothing is launched for it.
  const next = await messageLead(crew.id, { text: "and now?" });
  if (!next.ok) throw new Error(next.error);
  await until("the second turn ends", () => runs.get(next.runId)?.status === "succeeded");
  expect(launches()).toHaveLength(1);

  // A folder the project gets is read by the session that starts with the next message, the conversation kept.
  const api = dir("api");
  await trust.add([api], "card");
  projects.upsert(api, "api");
  const changed = await op("crew.update", [crew.id, { folders: [{ path: shop, base: null }, { path: api, base: null }] }, []]);
  if (!changed.ok) throw new Error(changed.error);
  await rests(sent.taskId);
  await followCrewChange(crew, changed.crew);
  const third = await messageLead(crew.id, { text: "read the new one" });
  if (!third.ok) throw new Error(third.error);
  await until("the third turn ends", () => runs.get(third.runId)?.status === "succeeded");
  expect(launches()).toHaveLength(2);
  const resumed = launches()[1]!;
  expect(valuesOf(resumed, "--add-dir")).toEqual([shop, api]);
  expect(valueOf(resumed, "--resume")).toBe(runs.get(sent.runId)!.claudeSessionId!);

  await deleteCrew(crew.id);
  expect(tasks.get(sent.taskId)).toBeNull();
  expect((await registry.findHostsOfTask(dataDir, sent.taskId)).owned).toEqual([]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a project without folders asks for no trust: the session's own folder is Agetor's", async () => {
  const crew = await crewOn([]);
  const before = launches().length;
  const sent = await messageLead(crew.id, { text: "hello" });
  if (!sent.ok) throw new Error(sent.error);
  await until("the turn ends", () => runs.get(sent.runId)?.status === "succeeded");
  expect(launches()).toHaveLength(before + 1);
  await deleteCrew(crew.id);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a full session and another harness each start a new one, and leave no process of the old one", async () => {
  harnesses.setEnabled("codex", true);
  const crew = await crewOn([]);
  const turn = async (text: string) => {
    const sent = await messageLead(crew.id, { text });
    if (!sent.ok) throw new Error(sent.error);
    await until(`the turn of "${text}" ends`, () => runs.get(sent.runId)?.status !== "running");
    const run = runs.get(sent.runId)!;
    expect(run.status).toBe("succeeded");
    await rests(sent.taskId);
    return run;
  };
  const alive = async (taskId: string) => (await registry.findHostsOfTask(dataDir, taskId)).owned.length;
  const before = launches().length;
  const first = await turn("one");
  __setSessionCharsForTest(1);
  const second = await turn("two").finally(() => __setSessionCharsForTest());
  expect(launches()).toHaveLength(before + 2);
  expect(valueOf(launches().at(-1)!, "--resume")).toBeUndefined();
  expect(second.claudeSessionId).not.toBe(first.claudeSessionId);
  expect(await alive(first.taskId)).toBe(1);

  expect((await openLead(crew.id, { agent: "codex" })).ok).toBe(true);
  expect(await alive(first.taskId)).toBe(0);
  const third = await turn("three");
  expect(third.agent).toBe("codex");
  const prompt = (): string =>
    readFileSync(process.env.ONESHOT_STUB_LOG!, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv: string[]; stdin: string }).findLast((e) => e.argv[0] === "exec")!.stdin;
  expect(prompt()).toMatch(/^<project_brief>[^]*the user:\n  one\n[^]*the user:\n  two\n[^]*<\/project_brief>\n\nthree$/);
  await turn("four");
  expect(prompt()).toBe("four");

  expect((await openLead(crew.id, { agent: "claude-code" })).ok).toBe(true);
  await turn("five");
  expect(valueOf(launches().at(-1)!, "--resume")).toBeUndefined();
  await deleteCrew(crew.id);
  expect(await alive(first.taskId)).toBe(0);
});
