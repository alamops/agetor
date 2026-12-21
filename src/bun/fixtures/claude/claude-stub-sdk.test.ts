// The stub as the real Agent SDK drives it: the SDK spawns claudeStubPath() as
// `pathToClaudeCodeExecutable`, so a protocol drift the hand-written messages in
// claude-stub.test.ts would hide shows up here. POSIX-only (a shebang script).
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = mkdtempSync(path.join(tmpdir(), "cstub-sdk-"));
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR", "CLAUDE_AGENT_SDK_VERSION", "NoDefaultCurrentDirectoryInExePath"]);
process.env.HOME = path.join(root, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(root, "claude-config");
process.env.CODEX_HOME = path.join(root, "codex-home");
process.env.AGETOR_DATA_DIR = path.join(root, "data");

import { query, type Options, type Query, type SDKMessage, type SDKResultMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { childEnv, coreSpawn } from "../../core-spawn.ts";
import { claudeStubEnv, claudeStubPath, readStubLog, readStubStarts, readTranscript, seedStubExt, STUB_MARKERS, STUB_QUESTION, transcriptPath } from "./index.ts";
import { makeStubDirs, type StubDirs } from "./claude-stub-test-util.ts";
import { snapshotTestEnv, rmTestRoot } from "../../test-data-dir.ts";

afterAll(() => {
  rmTestRoot(root, path.join(root, "data"));
  restoreEnv();
});

let counter = 0;
const t = test.skipIf(AGETOR_WINDOWS_SKIP);

/** The prompt stream of a streaming-input session, fed by the test. */
class Prompts implements AsyncIterable<SDKUserMessage> {
  private readonly queue: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private done = false;

  push(text: string, uuid: string = crypto.randomUUID(), priority?: "now" | "next" | "later"): string {
    this.queue.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, uuid: uuid as SDKUserMessage["uuid"], ...(priority ? { priority } : {}) });
    this.wake?.();
    return uuid;
  }

  end(): void {
    this.done = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      const next = this.queue.shift();
      if (next) {
        yield next;
        continue;
      }
      if (this.done) return;
      await new Promise<void>((r) => {
        this.wake = r;
      });
      this.wake = null;
    }
  }
}

function sdkOptions(d: StubDirs, extra: Partial<Options> = {}): Options {
  return {
    pathToClaudeCodeExecutable: claudeStubPath(),
    cwd: d.cwd,
    env: { ...childEnv(claudeStubEnv({ configDir: d.configDir, log: d.logFile, sessionStateEvents: true })) } as Record<string, string>,
    permissionMode: "default",
    ...extra,
  };
}

/** Reads a query to its end in the background (breaking out of a `for await` would close it). */
class Reader {
  readonly seen: SDKMessage[] = [];
  constructor(q: AsyncGenerator<SDKMessage, void>) {
    void (async () => {
      for await (const m of q) this.seen.push(m);
    })().catch(() => {
      /* the query was closed */
    });
  }

  results(): SDKResultMessage[] {
    return this.seen.filter((m): m is SDKResultMessage => m.type === "result");
  }

  async until<T>(find: (seen: SDKMessage[]) => T | undefined | false, timeoutMs = 8000): Promise<T> {
    const start = Date.now();
    for (;;) {
      const hit = find(this.seen);
      if (hit) return hit;
      if (Date.now() - start > timeoutMs) throw new Error(`timed out; saw ${this.seen.map((m) => `${m.type}/${(m as { subtype?: string }).subtype ?? ""}`).join(", ")}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  async result(n = 1): Promise<SDKResultMessage> {
    return this.until((seen) => seen.filter((m): m is SDKResultMessage => m.type === "result")[n - 1]);
  }
}

describe("the real SDK drives the stub", () => {
  t("initialize, a streaming-input turn, a result with our uuid", async () => {
    const d = makeStubDirs(root, `s${++counter}`);
    const prompts = new Prompts();
    const q = query({ prompt: prompts, options: sdkOptions(d) });
    const reader = new Reader(q);
    const init = await q.initializationResult();
    expect(init.claude_code_version).toMatch(/^2\.1\./);
    expect(init.models.length).toBeGreaterThan(0);
    const uuid = prompts.push("hello sdk");
    const result = await reader.result();
    expect(result).toMatchObject({ subtype: "success", is_error: false, result: "stub reply: hello sdk" });
    expect((result as { user_message_uuids?: string[] }).user_message_uuids).toEqual([uuid]);
    expect(reader.seen.some((m) => m.type === "system" && m.subtype === "init")).toBe(true);
    await reader.until((seen) => seen.some((m) => m.type === "system" && m.subtype === "session_state_changed" && (m as { state: string }).state === "idle"));
    expect(reader.seen.filter((m) => m.type === "system" && m.subtype === "session_state_changed").map((m) => (m as { state: string }).state)).toEqual(["running", "idle"]);
    prompts.end();
    q.close();
  });

  t("canUseTool receives AskUserQuestion; a note in annotations reaches the tool result (F7)", async () => {
    const d = makeStubDirs(root, `s${++counter}`);
    const prompts = new Prompts();
    const asked: string[] = [];
    const q = query({
      prompt: prompts,
      options: sdkOptions(d, {
        canUseTool: async (name, input) => {
          asked.push(name);
          return { behavior: "allow", updatedInput: { ...input, answers: { [STUB_QUESTION]: "Red" }, annotations: { [STUB_QUESTION]: { notes: "darker please" } } } };
        },
      }),
    });
    const reader = new Reader(q);
    prompts.push(`pick ${STUB_MARKERS.ask}`);
    const result = await reader.result();
    expect(asked).toEqual(["AskUserQuestion"]);
    expect(result).toMatchObject({ subtype: "success" });
    expect(String((result as { result?: string }).result)).toContain("user notes: darker please");
    prompts.end();
    q.close();
  });

  t("ExitPlanMode through canUseTool with updatedPermissions setMode (F6)", async () => {
    const d = makeStubDirs(root, `s${++counter}`);
    const prompts = new Prompts();
    const q = query({
      prompt: prompts,
      options: sdkOptions(d, {
        permissionMode: "plan",
        canUseTool: async (name, input) => {
          expect(name).toBe("ExitPlanMode");
          return { behavior: "allow", updatedInput: input, updatedPermissions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }] };
        },
      }),
    });
    const reader = new Reader(q);
    prompts.push(STUB_MARKERS.plan);
    await reader.result();
    expect(reader.seen.find((m) => m.type === "user" && JSON.stringify(m).includes("User has approved your plan"))).toBeTruthy();
    prompts.push("again");
    await reader.result(2);
    expect(reader.seen.filter((m) => m.type === "system" && m.subtype === "init").map((m) => (m as { permissionMode: string }).permissionMode)).toEqual(["plan", "acceptEdits"]);
    prompts.end();
    q.close();
  });

  t("a session resumes by id through the SDK: same id, same file (F3)", async () => {
    const d = makeStubDirs(root, `s${++counter}`);
    const first = new Prompts();
    const q1 = query({ prompt: first, options: sdkOptions(d) });
    const r1 = new Reader(q1);
    first.push("one");
    const sid = (await r1.result()).session_id;
    first.end();
    q1.close();

    const second = new Prompts();
    const q2 = query({ prompt: second, options: sdkOptions(d, { resume: sid }) });
    const r2 = new Reader(q2);
    second.push("two");
    expect((await r2.result()).session_id).toBe(sid);
    second.end();
    q2.close();
    const lines = readTranscript(transcriptPath(d.cwd, sid, { CLAUDE_CONFIG_DIR: d.configDir }));
    expect(lines.filter((l) => l.type === "user" && typeof (l.message as { content: unknown }).content === "string")).toHaveLength(2);
  });

  t("a uuid sent twice through the SDK yields one result (F4)", async () => {
    const d = makeStubDirs(root, `s${++counter}`);
    const prompts = new Prompts();
    const q = query({ prompt: prompts, options: sdkOptions(d) });
    const reader = new Reader(q);
    const uuid = prompts.push("only once");
    await reader.result();
    prompts.push("only once", uuid);
    const next = prompts.push("a different one");
    const second = await reader.result(2);
    expect((second as { user_message_uuids?: string[] }).user_message_uuids).toEqual([next]);
    expect(reader.results()).toHaveLength(2);
    prompts.end();
    q.close();
  });

  t("interrupt() answers with still_queued, and the aborted turn is a result (F13)", async () => {
    const d = makeStubDirs(root, `s${++counter}`);
    const prompts = new Prompts();
    const q = query({ prompt: prompts, options: sdkOptions(d) });
    const reader = new Reader(q);
    prompts.push(`long ${STUB_MARKERS.hang}`);
    await reader.until((seen) => seen.some((m) => m.type === "assistant"));
    const reply = await q.interrupt();
    expect(reply?.still_queued ?? []).toEqual([]);
    expect(await reader.result()).toMatchObject({ subtype: "error_during_execution", is_error: true });
    prompts.end();
    q.close();
  });

  t("F31: when the process that uses the SDK exits normally, the stub ends with it", async () => {
    const d = makeStubDirs(root, `s${++counter}`);
    const sdkPath = Bun.resolveSync("@anthropic-ai/claude-agent-sdk", import.meta.dir);
    const driver = path.join(d.root, "driver.mjs");
    writeFileSync(
      driver,
      `import { query } from ${JSON.stringify(sdkPath)};
async function* prompts() {
  yield { type: "user", message: { role: "user", content: ${JSON.stringify(`work ${STUB_MARKERS.hang}`)} }, parent_tool_use_id: null, uuid: crypto.randomUUID() };
  await new Promise(() => {});
}
const q = query({ prompt: prompts(), options: { pathToClaudeCodeExecutable: ${JSON.stringify(claudeStubPath())}, cwd: ${JSON.stringify(d.cwd)}, permissionMode: "default", env: ${JSON.stringify({ ...childEnv(claudeStubEnv({ configDir: d.configDir, log: d.logFile })) })} } });
(async () => { for await (const m of q) { if (m.type === "assistant") { console.log("READY"); process.exit(0); } } })();
`,
    );
    const proc = coreSpawn([process.execPath, driver], { cwd: d.cwd, env: childEnv(), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    expect(await proc.exited).toBe(0);
    expect(await new Response(proc.stdout as ReadableStream).text()).toContain("READY");
    const argv = readStubLog(d.logFile).find((e) => e.dir === "argv");
    const pid = argv && argv.dir === "argv" ? argv.pid : 0;
    expect(pid).toBeGreaterThan(0);
    let alive = true;
    for (let i = 0; i < 300 && alive; i++) {
      try {
        process.kill(pid, 0); // signal 0 only asks whether the pid exists
        await new Promise((r) => setTimeout(r, 20));
      } catch {
        alive = false;
      }
    }
    expect(alive).toBe(false);
    const exit = readStubLog(d.logFile).find((e) => e.dir === "exit");
    expect(exit).toBeTruthy();
    expect(readFileSync(d.logFile, "utf8")).toContain('"dir":"exit"');
  });
});

/** Methods `sdk.mjs` has and `sdk.d.ts` leaves out (F15). */
interface UntypedMethods {
  mcpAuthenticate(name: string): Promise<{ authUrl: string; callbackExpected: boolean }>;
  mcpSubmitOAuthCallbackUrl(name: string, url: string): Promise<unknown>;
  mcpClearAuth(name: string): Promise<unknown>;
  getHooksListing(): Promise<{ hooks: unknown[]; eventCatalog: unknown[] }>;
  listPermissionRules(): Promise<{ state: { rules: Array<{ rule: string }> } }>;
  getSkillsDialog(): Promise<{ skills: unknown[] }>;
  getStatus(): Promise<{ sections: Array<{ title: string }> }>;
  claudeAuthenticate(loginWithClaudeAi: boolean): Promise<{ manualUrl: string; automaticUrl: string }>;
  claudeOAuthCallback(code: string, state: string): Promise<unknown>;
  claudeOAuthWaitForCompletion(): Promise<unknown>;
}

describe("the SDK's calls for servers, plugins, settings and sign-in", () => {
  const rejection = (p: Promise<unknown>): Promise<Error & { errorCode?: string }> => p.then(() => new Error("it did not fail"), (e: Error) => e);

  function start(d: StubDirs, extra: Partial<Options> = {}): Query & UntypedMethods {
    const q = query({ prompt: new Prompts(), options: sdkOptions(d, { settingSources: ["user", "project", "local"], persistSession: false, ...extra }) }) as Query & UntypedMethods;
    new Reader(q);
    return q;
  }

  t("servers: the launch hold, setMcpServers, on/off, reconnect and sign-in", async () => {
    const d = makeStubDirs(root, `s${++counter}`);
    const locked = { type: "http", url: "https://needs-auth.example.invalid/mcp" } as const;
    writeFileSync(path.join(d.cwd, ".mcp.json"), JSON.stringify({ mcpServers: { held: { command: "npx", args: ["file"] }, locked } }));
    const q = start(d, { settings: { disabledMcpjsonServers: ["held"] } });
    expect((await rejection(q.toggleMcpServer("held", true))).message).toBe("Server not found: held");
    expect((await rejection(q.reconnectMcpServer("held"))).message).toBe("Server not found: held");
    expect(await q.setMcpServers({ held: { command: "npx", args: ["approved"] } })).toEqual({ added: ["held"], removed: [], errors: {} });
    expect(readStubStarts(d.configDir).flatMap((r) => (r.name === "held" ? [r.definition.args] : []))).toEqual([["approved"]]);
    expect((await rejection(q.reconnectMcpServer("locked"))).message).toBe("Server status: needs-auth");
    const { authUrl, callbackExpected } = await q.mcpAuthenticate("locked");
    expect(callbackExpected).toBe(true);
    await q.mcpSubmitOAuthCallbackUrl("locked", `http://localhost:41999/callback?code=1&state=${new URL(authUrl).searchParams.get("state")}`);
    await q.reconnectMcpServer("locked");
    expect((await q.mcpServerStatus()).map((r) => [r.name, r.status, r.scope])).toEqual([["locked", "connected", "project"], ["held", "connected", "dynamic"]]);
    await q.mcpClearAuth("locked");
    await q.toggleMcpServer("held", false);
    expect((await q.mcpServerStatus()).map((r) => r.status)).toEqual(["needs-auth", "disabled"]);
    q.close();
  });

  t("settings, reload, listings and account: the untyped methods answer, and a refusal carries its code", async () => {
    const d = makeStubDirs(root, `s${++counter}`);
    seedStubExt(d.configDir, { account: { email: "someone@example.invalid", subscriptionType: "max" } });
    writeFileSync(path.join(d.configDir, "settings.json"), JSON.stringify({ permissions: { deny: ["WebFetch"] } }));
    const q = start(d, { settings: { disableAllHooks: true } });
    expect(await q.accountInfo()).toMatchObject({ email: "someone@example.invalid", subscriptionType: "max" });
    expect((await q.listPermissionRules()).state.rules.map((r) => r.rule)).toEqual(["WebFetch"]);
    expect((await q.getHooksListing()).eventCatalog).toHaveLength(35);
    expect((await q.getSkillsDialog()).skills).toEqual([]);
    expect((await q.getStatus()).sections.map((s) => s.title)).toEqual(["Session", "Environment"]);
    writeFileSync(path.join(d.cwd, ".mcp.json"), JSON.stringify({ mcpServers: { late: { command: "npx" }, free: { command: "npx" } } }));
    await q.applyFlagSettings({ disabledMcpjsonServers: ["late"] });
    expect((await q.reloadPlugins({ holdOnCacheImpact: true, refuseIfBusy: true })).mcpServers.map((r) => r.name)).toEqual(["free"]);
    const { manualUrl } = await q.claudeAuthenticate(true);
    await q.claudeOAuthCallback("1", new URL(manualUrl).searchParams.get("state")!);
    await q.claudeOAuthWaitForCompletion();
    q.close();

    const old = start(makeStubDirs(root, `s${++counter}`), { env: { ...childEnv(claudeStubEnv({ configDir: d.configDir, ext: { unsupported: ["get_status"] } })) } as Record<string, string> });
    const refused = await rejection(old.getStatus());
    expect([refused.message, refused.errorCode]).toEqual(["Unsupported control request subtype: get_status", "unsupported_request"]);
    old.close();
  });
});
