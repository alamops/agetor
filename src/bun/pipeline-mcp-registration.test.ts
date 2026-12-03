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
  PIPELINE_MCP_TOKEN_ENV,
  acpMcpServer,
  claudeMcpArgs,
  codexMcpArgs,
  pipelineMcpRegistration,
  pipelineMcpUrl,
  releasePipelineMcp,
} = await import("./pipeline-mcp-registration.ts");
const { dataDir } = await import("./db-path.ts");
const { redactLogText } = await import("./core-log.ts");

const dir = path.join(dataDir, "pipeline-mcp");

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmTestDataDir(OWN_DATA_DIR);
});

const TOKEN = "c0ffee11c0ffee11c0ffee11c0ffee11c0ffee11c0ffee11c0ffee11c0ffee11";
const mcp = (stepTaskId: string, token = TOKEN) => ({
  url: `http://127.0.0.1:4317/mcp/pipeline/${stepTaskId}`,
  token,
  stepTaskId,
});
const mode = (file: string) => statSync(file).mode & 0o777;

test("the URL is the core's loopback address on the port it serves", () => {
  const prev = process.env.AGETOR_API_PORT;
  process.env.AGETOR_API_PORT = "45123";
  try {
    expect(pipelineMcpUrl("step-url")).toBe("http://127.0.0.1:45123/mcp/pipeline/step-url");
  } finally {
    if (prev === undefined) delete process.env.AGETOR_API_PORT;
    else process.env.AGETOR_API_PORT = prev;
  }
});

describe("per-kind pieces", () => {
  test("claude-code: a 0600 config file in a 0700 directory, carrying the url and the bearer header", () => {
    const pieces = pipelineMcpRegistration("claude-code", mcp("step-claude"));
    expect(pieces).toEqual({ claudeConfigPath: path.join(dir, "step-claude.claude.json") });
    expect(mode(dir)).toBe(0o700);
    expect(mode(pieces.claudeConfigPath!)).toBe(0o600);
    expect(JSON.parse(readFileSync(pieces.claudeConfigPath!, "utf8"))).toEqual({
      mcpServers: {
        pipeline: { type: "http", url: mcp("step-claude").url, headers: { Authorization: `Bearer ${TOKEN}` } },
      },
    });
  });

  test("codex: a 0600 env file that sh can source, exporting the variable the -c override names", () => {
    const pieces = pipelineMcpRegistration("codex", mcp("step-codex", "quo'te $(x) token-value"));
    expect(pieces).toEqual({ envFile: path.join(dir, "step-codex.codex.env") });
    expect(mode(pieces.envFile!)).toBe(0o600);
    const out = Bun.spawnSync(["sh", "-c", '. "$1" && printf %s "$PIPELINE_MCP_TOKEN"', "sh", pieces.envFile!]);
    expect(out.stdout.toString()).toBe("quo'te $(x) token-value");
    expect(codexMcpArgs("u")).toContain(`mcp_servers.pipeline.bearer_token_env_var="${PIPELINE_MCP_TOKEN_ENV}"`);
  });

  test("fx writes no file; its entry carries the token in a header only", () => {
    expect(pipelineMcpRegistration("fx", mcp("step-fx"))).toEqual({});
    expect(readdirSync(dir).filter((f) => f.startsWith("step-fx"))).toEqual([]);
    const entry = acpMcpServer(mcp("step-fx").url, TOKEN);
    expect(entry).toEqual({
      type: "http",
      name: "pipeline",
      url: mcp("step-fx").url,
      headers: [{ name: "Authorization", value: `Bearer ${TOKEN}` }],
    });
    expect(entry.url).not.toContain(TOKEN);
  });

  test("no kind gets the token in what goes into argv", () => {
    const kinds: AgentKind[] = ["claude-code", "codex", "cursor", "gemini", "fx", "antigravity", "copilot", "opencode"];
    for (const kind of kinds) {
      const pieces = pipelineMcpRegistration(kind, mcp(`step-argv-${kind}`));
      const argv = [
        ...(pieces.claudeConfigPath ? claudeMcpArgs(pieces.claudeConfigPath) : []),
        ...(pieces.envFile ? codexMcpArgs(mcp(`step-argv-${kind}`).url) : []),
      ];
      expect(JSON.stringify([pieces, argv])).not.toContain(TOKEN);
    }
  });

  test("the token is registered for log redaction", () => {
    const secret = "5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed";
    pipelineMcpRegistration("fx", mcp("step-redact", secret));
    const line = redactLogText(`request failed for ${secret}.`);
    expect(line).toContain("request failed for");
    expect(line).not.toContain(secret);
  });
});

describe("writes and removal", () => {
  test("a later launch replaces the file; release removes both and is safe to repeat", async () => {
    const first = pipelineMcpRegistration("claude-code", mcp("step-again", "first-token-value"));
    const second = pipelineMcpRegistration("claude-code", mcp("step-again", "second-token-value"));
    expect(second.claudeConfigPath).toBe(first.claudeConfigPath!);
    expect(readFileSync(second.claudeConfigPath!, "utf8")).toContain("second-token-value");
    const env = pipelineMcpRegistration("codex", mcp("step-again")).envFile!;
    const other = pipelineMcpRegistration("claude-code", mcp("step-other")).claudeConfigPath!;

    await releasePipelineMcp("step-again");
    expect(existsSync(second.claudeConfigPath!)).toBe(false);
    expect(existsSync(env)).toBe(false);
    expect(existsSync(other)).toBe(true);
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    await releasePipelineMcp("step-again");
  });

  test("a link planted at the target is replaced, never written through", () => {
    pipelineMcpRegistration("claude-code", mcp("step-seed"));
    const victim = path.join(OWN_DATA_DIR, "victim.txt");
    writeFileSync(victim, "untouched");
    const target = path.join(dir, "step-link.claude.json");
    symlinkSync(victim, target);
    pipelineMcpRegistration("claude-code", mcp("step-link"));
    expect(readFileSync(victim, "utf8")).toBe("untouched");
    expect(lstatSync(target).isFile()).toBe(true);
  });

  test("a linked directory is refused for writes and left alone by release", async () => {
    const elsewhere = mkdtempSync(path.join(tmpdir(), "agetor-pipeline-mcp-elsewhere-"));
    const kept = path.join(elsewhere, "step-dir.claude.json");
    writeFileSync(kept, "keep");
    rmSync(dir, { recursive: true, force: true });
    symlinkSync(elsewhere, dir);
    try {
      expect(() => pipelineMcpRegistration("claude-code", mcp("step-dir"))).toThrow(/plain directory/);
      await releasePipelineMcp("step-dir");
      expect(readFileSync(kept, "utf8")).toBe("keep");
    } finally {
      rmSync(dir, { force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  test("a step id that is not a file name is refused", async () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    expect(() => pipelineMcpRegistration("claude-code", mcp("../escape"))).toThrow();
    expect(existsSync(path.join(dataDir, "escape.claude.json"))).toBe(false);
    await releasePipelineMcp("../escape");
  });
});
