// A pipeline step's token reaches codex through an env file (docs/plans/agent-host-claude-sdk.md T70: ported from the
// old tmux driver's test file, host path only). POSIX-only: a real agent host and a shell stand-in for codex.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestRoot, snapshotTestEnv } from "./test-data-dir.ts";

const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);
const ROOT = mkdtempSync(path.join(tmpdir(), "cxenv-"));
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");
mkdirSync(process.env.HOME, { recursive: true });
afterAll(() => {
  restoreEnv();
  rmTestRoot(ROOT, path.join(ROOT, "data"));
});

const STEP_TOKEN = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

// A pipeline step's token reaches codex through an env file the registry wrote: spawnAgent hands it to the agent host,
// whose launch reads it into codex's environment, keeps it out of argv and deletes it before codex starts. Covers the
// whole path: registration, the real codex driver (no fake), a real agent host and a stand-in for codex.
test.skipIf(AGETOR_WINDOWS_SKIP)("spawnAgent hands a codex step's env file to the agent host: argv names only the variable, codex reads the token, and the file is gone before it starts", async () => {
  const { spawnAgent } = await import("./agents.ts");
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-codex-spawn-env-"));
  const envFile = path.join(dir, "pipeline-mcp.step-1.codex.env");
  writeFileSync(envFile, `export PIPELINE_MCP_TOKEN='${STEP_TOKEN}'\n`, { mode: 0o600 });
  const seen = path.join(dir, "seen");
  const argvSeen = path.join(dir, "argv");
  // Stands in for codex, as above: records what it was given.
  const codex = path.join(dir, "codex");
  writeFileSync(
    codex,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.166.0"; exit 0; fi\n`
      + `cat >/dev/null\nprintf '%s ' "$*" > '${argvSeen}'\n`
      + `printf "%s " "$PIPELINE_MCP_TOKEN" > '${seen}'; test -e '${envFile}' && printf present >> '${seen}' || printf gone >> '${seen}'\n`,
  );
  chmodSync(codex, 0o755);
  const prevDriver = process.env.AGETOR_CODEX_DRIVER;
  delete process.env.AGETOR_CODEX_DRIVER;
  const runId = `run-codexspawn-${randomUUID()}`;
  try {
    const agent = await spawnAgent({
      taskId: `task-codexspawn-${randomUUID()}`,
      runId,
      harness: { id: "codex-spawn-env", kind: "codex", label: "codex", isBuiltin: false, home: null, bin: codex, env: {}, enabled: true },
      prompt: "hello",
      cwd: dir,
      onChunk: () => {},
      opts: {
        model: "gpt-5.5",
        effort: "high",
        pipelineMcp: { url: "http://127.0.0.1:4317/mcp/pipeline/step-1", token: STEP_TOKEN, stepTaskId: "step-1", envFile },
      },
    });
    await agent.done;
  } finally {
    if (prevDriver !== undefined) process.env.AGETOR_CODEX_DRIVER = prevDriver;
  }
  try {
    expect(readFileSync(argvSeen, "utf8")).toContain(`mcp_servers.pipeline.bearer_token_env_var="PIPELINE_MCP_TOKEN"`);
    expect(readFileSync(argvSeen, "utf8")).not.toContain(STEP_TOKEN);
    expect(readFileSync(seen, "utf8")).toBe(`${STEP_TOKEN} gone`);
    expect(existsSync(envFile)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
