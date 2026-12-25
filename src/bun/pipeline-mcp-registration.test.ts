// POSIX-only test suite (shell/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

/**
 * The per-kind `pipeline` MCP registration: what each launch writes, with which
 * modes, and that the step token is never in argv
 * (docs/architecture/security.md).
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestDataDir } from "./test-data-dir.ts";
import type { AgentKind } from "../shared/types.ts";

// Top-level: db-path.ts captures AGETOR_DATA_DIR at first import.
const OWN_DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-pipeline-mcp-reg-"));
process.env.AGETOR_DATA_DIR = OWN_DATA_DIR;

const {
  PIPELINE_MCP_MIN_CLI_VERSION,
  PIPELINE_MCP_SERVER,
  PIPELINE_MCP_TOKEN_ENV,
  codexConfigDefinesServer,
  claudeMcpArgs,
  codexMcpArgs,
  pipelineMcpRegistration,
  pipelineMcpUrl,
  releasePipelineMcp,
  opencodeRunRegistration,
  sweepPipelineMcpFiles,
} = await import("./pipeline-mcp-registration.ts");
const { acpMcpServer } = await import("./acp-mcp.ts");
const { dataDir } = await import("./db-path.ts");
const { redactLogText } = await import("./core-log.ts");

const fileOf = (name: string) => path.join(dataDir, `pipeline-mcp.${name}`);
/** Every launch file in the data dir (never the key), by its name after the prefix. */
const launchFiles = () =>
  readdirSync(dataDir)
    .filter((f) => f.startsWith("pipeline-mcp.") && f !== "pipeline-mcp.key")
    .map((f) => f.slice("pipeline-mcp.".length));

if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  for (const name of launchFiles()) rmSync(fileOf(name), { force: true });
  rmTestDataDir(OWN_DATA_DIR);
});

const TOKEN = "c0ffee11c0ffee11c0ffee11c0ffee11c0ffee11c0ffee11c0ffee11c0ffee11";
const mcp = (stepTaskId: string, token = TOKEN) => ({
  url: `http://127.0.0.1:4317/mcp/pipeline/${stepTaskId}`,
  token,
  stepTaskId,
});
const mode = (file: string) => statSync(file).mode & 0o777;

test.skipIf(AGETOR_WINDOWS_SKIP)("the URL is the core's loopback address on the port it serves", () => {
  const prev = process.env.AGETOR_API_PORT;
  process.env.AGETOR_API_PORT = "45123";
  try {
    expect(pipelineMcpUrl("step-url")).toBe("http://127.0.0.1:45123/mcp/pipeline/step-url");
  } finally {
    if (prev === undefined) delete process.env.AGETOR_API_PORT;
    else process.env.AGETOR_API_PORT = prev;
  }
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("per-kind pieces", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("claude-code: a 0600 config file in the data dir, carrying the url and the bearer header", () => {
    const pieces = pipelineMcpRegistration("claude-code", mcp("step-claude"));
    expect(pieces).toEqual({ configPath: fileOf("step-claude.claude.json") });
    expect(mode(pieces.configPath!)).toBe(0o600);
    expect(JSON.parse(readFileSync(pieces.configPath!, "utf8"))).toEqual({
      mcpServers: {
        pipeline: { type: "http", url: mcp("step-claude").url, headers: { Authorization: `Bearer ${TOKEN}` } },
      },
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("codex: a 0600 env file that sh can source, exporting the variable the -c override names", () => {
    const pieces = pipelineMcpRegistration("codex", mcp("step-codex", "quo'te $(x) token-value"));
    expect(pieces).toEqual({ envFile: fileOf("step-codex.codex.env") });
    expect(mode(pieces.envFile!)).toBe(0o600);
    const out = Bun.spawnSync(["sh", "-c", '. "$1" && printf %s "$PIPELINE_MCP_TOKEN"', "sh", pieces.envFile!]);
    expect(out.stdout.toString()).toBe("quo'te $(x) token-value");
    expect(codexMcpArgs("u")).toContain(`mcp_servers.pipeline.bearer_token_env_var="${PIPELINE_MCP_TOKEN_ENV}"`);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("fx writes no file; its entry carries the token in a header only", () => {
    expect(pipelineMcpRegistration("fx", mcp("step-fx"))).toEqual({});
    expect(launchFiles().filter((f) => f.startsWith("step-fx"))).toEqual([]);
    const entry = acpMcpServer(mcp("step-fx").url, TOKEN, "pipeline");
    expect(entry).toEqual({
      type: "http",
      name: "pipeline",
      url: mcp("step-fx").url,
      headers: [{ name: "Authorization", value: `Bearer ${TOKEN}` }],
    });
    expect(entry.url).not.toContain(TOKEN);
  });

  // What argv and env carry is pinned per kind in agents.test.ts; here, what a
  // registration leaves on disk.
  test.skipIf(AGETOR_WINDOWS_SKIP)("only the file of claude, copilot and codex holds a launch's token; every other kind leaves nothing", () => {
    const secret = "0ddba11-0ddba11-0ddba11-token-for-this-test-only";
    const kinds: AgentKind[] = ["claude-code", "codex", "cursor", "gemini", "fx", "antigravity", "copilot", "opencode"];
    for (const kind of kinds) pipelineMcpRegistration(kind, mcp(`step-disk-${kind}`, secret));
    const holding = launchFiles().filter((f) => readFileSync(fileOf(f), "utf8").includes(secret));
    expect(holding.sort()).toEqual(["step-disk-claude-code.claude.json", "step-disk-codex.codex.env", "step-disk-copilot.claude.json"]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the token is registered for log redaction", () => {
    const secret = "5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed";
    pipelineMcpRegistration("fx", mcp("step-redact", secret));
    const line = redactLogText(`request failed for ${secret}.`);
    expect(line).toContain("request failed for");
    expect(line).not.toContain(secret);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("when a launch must not register", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a codex config that already defines a server of our name, however it spells it", () => {
    for (const text of [
      '[mcp_servers.pipeline]\ncommand = "my-server"\n',
      '[mcp_servers."pipeline"]\nurl = "http://x"\n',
      '[mcp_servers.pipeline.env]\nA = "1"\n',
      'mcp_servers.pipeline.command = "x"\n',
      '[mcp_servers]\npipeline = { command = "x" }\n',
      // Unparsable, but the table header is plain to see.
      'broken = = 1\n[mcp_servers.pipeline]\n',
    ]) {
      expect({ text, clash: codexConfigDefinesServer(text) }).toEqual({ text, clash: true });
    }
    for (const text of [
      "",
      'model = "gpt-6"\n[mcp_servers.context7]\ncommand = "x"\n',
      '[mcp_servers.pipeline-ci]\ncommand = "x"\n',
      '# [mcp_servers.pipeline]\nmodel = "x"\n',
    ]) {
      expect({ text, clash: codexConfigDefinesServer(text) }).toEqual({ text, clash: false });
    }
  });

  // `x = = 1` makes the whole file unreadable to the TOML parser, so these go
  // through the spelled-out scan, which must still tell our name from others.
  test.skipIf(AGETOR_WINDOWS_SKIP)("a config the parser can't read is scanned for the table or dotted key, and only our exact name counts", () => {
    const broken = "x = = 1\n";
    for (const text of [
      'mcp_servers.pipeline.url = "http://x"\n',
      '[ mcp_servers . "pipeline" ]\nurl = "http://x"\n',
      "  [mcp_servers.'pipeline'.env]\nA = \"1\"\n",
    ]) {
      expect({ text, clash: codexConfigDefinesServer(broken + text) }).toEqual({ text, clash: true });
    }
    for (const text of [
      '[mcp_servers.pipeline-ci]\ncommand = "x"\n',
      '[mcp_servers.pipelines]\ncommand = "x"\n',
      'mcp_servers.pipeline_ci.command = "x"\n',
      '# [mcp_servers.pipeline]\n',
      'note = "mcp_servers.pipeline"\n',
    ]) {
      expect({ text, clash: codexConfigDefinesServer(broken + text) }).toEqual({ text, clash: false });
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("only the kinds that take the server from argv or a file have a version floor", () => {
    expect(Object.keys(PIPELINE_MCP_MIN_CLI_VERSION).sort()).toEqual(["claude-code", "codex", "copilot", "gemini"]);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("writes and removal", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a later launch replaces the file; release removes both and is safe to repeat", async () => {
    const first = pipelineMcpRegistration("claude-code", mcp("step-again", "first-token-value"));
    const second = pipelineMcpRegistration("claude-code", mcp("step-again", "second-token-value"));
    expect(second.configPath).toBe(first.configPath!);
    expect(readFileSync(second.configPath!, "utf8")).toContain("second-token-value");
    const env = pipelineMcpRegistration("codex", mcp("step-again")).envFile!;
    const other = pipelineMcpRegistration("claude-code", mcp("step-other")).configPath!;

    await releasePipelineMcp("step-again");
    expect(existsSync(second.configPath!)).toBe(false);
    expect(existsSync(env)).toBe(false);
    expect(existsSync(other)).toBe(true);
    expect(launchFiles().filter((f) => f.endsWith(".tmp"))).toEqual([]);
    await releasePipelineMcp("step-again");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a link planted at the target is replaced, never written through", () => {
    pipelineMcpRegistration("claude-code", mcp("step-seed"));
    const victim = path.join(OWN_DATA_DIR, "victim.txt");
    writeFileSync(victim, "untouched");
    const target = fileOf("step-link.claude.json");
    symlinkSync(victim, target);
    pipelineMcpRegistration("claude-code", mcp("step-link"));
    expect(readFileSync(victim, "utf8")).toBe("untouched");
    expect(lstatSync(target).isFile()).toBe(true);
  });

  // A folder of their own could be swapped for a link between a check and a
  // write, so the files have none: a planted `pipeline-mcp` link is never used.
  test.skipIf(AGETOR_WINDOWS_SKIP)("nothing goes through a folder: a planted pipeline-mcp link is neither written into nor emptied", async () => {
    const elsewhere = mkdtempSync(path.join(tmpdir(), "agetor-pipeline-mcp-elsewhere-"));
    const kept = path.join(elsewhere, "step-dir.claude.json");
    writeFileSync(kept, "keep");
    const planted = path.join(dataDir, "pipeline-mcp");
    symlinkSync(elsewhere, planted);
    try {
      const file = pipelineMcpRegistration("claude-code", mcp("step-dir")).configPath!;
      expect(path.dirname(file)).toBe(dataDir);
      await releasePipelineMcp("step-dir");
      await sweepPipelineMcpFiles(async () => false);
      expect(readdirSync(elsewhere)).toEqual(["step-dir.claude.json"]);
      expect(readFileSync(kept, "utf8")).toBe("keep");
    } finally {
      rmSync(planted, { force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("OpenCode 1.x gets a 0600 settings file, which goes with the task", async () => {
    const file = opencodeRunRegistration(mcp("step-oc"), { ...PIPELINE_MCP_SERVER, name: "project_tools" }).configPath!;
    expect(mode(file)).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      mcp: { project_tools: { type: "remote", url: mcp("step-oc").url, headers: { Authorization: `Bearer ${TOKEN}` }, oauth: false } },
    });
    expect(redactLogText(TOKEN)).not.toContain(TOKEN);
    await releasePipelineMcp("step-oc");
    expect(existsSync(file)).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a step id that is not a file name is refused", async () => {
    expect(() => pipelineMcpRegistration("claude-code", mcp("../escape"))).toThrow();
    expect(existsSync(path.join(dataDir, "escape.claude.json"))).toBe(false);
    await releasePipelineMcp("../escape");
  });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("the boot sweep removes the token files of steps with no live run, and nothing else", async () => {
  for (const id of ["sweep-live", "sweep-dead"]) {
    pipelineMcpRegistration("claude-code", mcp(id, "sweep-token-synthetic-0123456789"));
    pipelineMcpRegistration("codex", mcp(id, "sweep-token-synthetic-0123456789"));
    opencodeRunRegistration(mcp(id, "sweep-token-synthetic-0123456789"), PIPELINE_MCP_SERVER);
  }
  writeFileSync(fileOf("sweep-dead.claude.json.0a1b2c3d4e5f.tmp"), "half-written");
  const key = path.join(dataDir, "pipeline-mcp.key");
  const hadKey = existsSync(key);
  if (!hadKey) writeFileSync(key, "k");
  writeFileSync(path.join(dataDir, "unrelated.txt"), "kept");

  await sweepPipelineMcpFiles(async (id) => id === "sweep-live");

  expect(launchFiles().filter((f) => f.startsWith("sweep-")).sort())
    .toEqual(["sweep-live.claude.json", "sweep-live.codex.env", "sweep-live.opencode.json"]);
  expect(existsSync(key)).toBe(true);
  expect(existsSync(path.join(dataDir, "unrelated.txt"))).toBe(true);
  rmSync(path.join(dataDir, "unrelated.txt"));
  if (!hadKey) rmSync(key);
});
