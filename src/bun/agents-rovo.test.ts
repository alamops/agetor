import { afterAll, afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Harness } from "../shared/types.ts";
import { modelDisplayName } from "../shared/model-display.ts";
import { supportedEfforts } from "../shared/types.ts";
import { rmTestDataDir, snapshotTestEnv } from "./test-data-dir.ts";

const dir = mkdtempSync(path.join(tmpdir(), "agetor-rovo-"));
process.env.AGETOR_DATA_DIR = dir;
const { buildCommand, harnessEnv, resolveBin, spawnAgent } = await import("./agents.ts");
const { checkHarness, upgradeHintFor } = await import("./agent-status.ts");
const { __testing: discovery } = await import("./agent-discovery.ts");
const rovo: Harness = {
  id: "rovo", kind: "rovo", label: "Rovo CLI", isBuiltin: true,
  home: null, bin: null, env: {}, enabled: true,
};
const stub = path.resolve(import.meta.dir, "fixtures/rovo/rovo-acp-stub.ts");
let restore: () => void;

beforeEach(() => {
  restore = snapshotTestEnv(["AGETOR_ROVO_BIN", "AGETOR_ROVO_ARGS", "AGETOR_ROVO_DRIVER", "AGETOR_TEST_NO_REAL_AGENTS"]);
  process.env.AGETOR_ROVO_BIN = stub;
  delete process.env.AGETOR_ROVO_ARGS;
});

afterEach(() => restore());
afterAll(() => { rmTestDataDir(dir); });

test("the default model label is scoped to Rovo, no effort or discovery probe", async () => {
  expect(modelDisplayName("rovo", "auto")).toBe("CLI default");
  expect(modelDisplayName(null, "auto")).toBe("Auto");
  expect(supportedEfforts("rovo", "auto")).toEqual([]);
  expect(await discovery.discoverRovo()).toEqual([]);
});

test("the configured executable wins, with only ACP arguments on the command line", () => {
  expect(resolveBin(rovo)).toBe(stub);
  const alias = { ...rovo, bin: "/opt/bin/rovo", env: { MY_OPTION: "value" } };
  process.env.AGETOR_ROVO_ARGS = "--site-url https://example.atlassian.net";
  for (const resumeSessionId of [null, "session-to-load"]) {
    const built = buildCommand(alias, "private prompt", { model: "auto", mode: "ask", effort: null, resumeSessionId });
    expect(built.cmd).toEqual([alias.bin, "acp", "--site-url", "https://example.atlassian.net"]);
    expect(built.env).toEqual({ MY_OPTION: "value", ROVO_UPGRADE_MODE: "off" });
  }
  expect(() => buildCommand(alias, "p", { mode: "auto" })).toThrow("Ask");
  expect(() => buildCommand(alias, "p", { model: "other" })).toThrow("configured model");
});

test("the launcher inherits HOME, including when a stale account has a rejected override", () => {
  for (const override of [{ home: dir }, { env: { HOME: dir } }]) {
    const stale = { ...rovo, ...override };
    expect(harnessEnv(stale)).not.toHaveProperty("HOME");
    expect(() => buildCommand(stale, "p")).toThrow("custom home");
  }
  expect({ ...process.env, ...buildCommand(rovo, "p").env }.HOME).toBe(process.env.HOME);
});

test.skipIf(process.platform === "win32")("status requires the Rovo CLI banner and never claims a login", async () => {
  expect(await checkHarness(rovo)).toMatchObject({
    available: true, loggedIn: null, authHelp: expect.stringContaining("rovo login"),
  });
  expect(await checkHarness({ ...rovo, bin: "/bin/echo" })).toMatchObject({
    available: false, reason: expect.stringContaining("identify Atlassian Rovo CLI"),
  });
  expect(await checkHarness({ ...rovo, bin: "/nonexistent/rovo" })).toMatchObject({
    available: false, installHint: expect.stringContaining("atlassian.com"),
  });
  expect(upgradeHintFor("rovo", "/opt/homebrew/bin/rovo")).toBe("rovo upgrade");
});

test.skipIf(process.platform === "win32")("Rovo starts share the in-flight and cached identity probe", async () => {
  const bin = path.join(dir, "count-probes");
  writeFileSync(bin, `#!/bin/sh
echo "$1" >> "$0.calls"
echo "Rovo CLI: 1"
`, { mode: 0o755 });
  const harness = { ...rovo, bin };
  const start = () => checkHarness(harness, { freshAuth: true });
  const statuses = await Promise.all([start(), start()]);
  expect(statuses.every((status) => status.available)).toBe(true);
  expect((await start()).available).toBe(true);
  expect(readFileSync(bin + ".calls", "utf8")).toBe("--version\n");

  await checkHarness(harness, { freshVersion: true });
  expect(readFileSync(bin + ".calls", "utf8")).toBe("--version\n--version\n");
});

test.skipIf(process.platform === "win32")("an expired Rovo banner only covers transient failures for the same binary and env", async () => {
  const bin = path.join(dir, "flaky-probe");
  writeFileSync(bin, `#!/bin/sh
[ -f "$0.fail" ] && exit 1
echo "Rovo CLI: 1"
`, { mode: 0o755 });
  const harness = { ...rovo, bin };
  expect((await checkHarness(harness)).available).toBe(true);
  writeFileSync(bin + ".fail", "");
  setSystemTime(new Date(Date.now() + 61_000));
  try {
    const start = { freshAuth: true };
    expect(await checkHarness(harness, start)).toMatchObject({ available: true, version: "Rovo CLI: 1" });
    expect((await checkHarness({ ...harness, env: { SITE: "other" } }, start)).available).toBe(false);
    writeFileSync(bin, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    expect((await checkHarness(harness, start)).available).toBe(false);
  } finally {
    setSystemTime();
  }
});

test("the fake driver preserves the previous session without launching a CLI", async () => {
  process.env.AGETOR_ROVO_DRIVER = "fake";
  const sessions: string[] = [];
  for (const resumeSessionId of [null, "prior"]) {
    const agent = await spawnAgent({
      taskId: "t", runId: crypto.randomUUID(), cwd: dir, harness: rovo, prompt: "fake",
      opts: { resumeSessionId }, onChunk: () => {}, onSessionId: (id) => sessions.push(id),
    });
    expect(await agent.done).toBe(0);
  }
  expect(sessions).toEqual(["fake-rovo-session-t", "prior"]);
});

// Opt-in checks only the passive status probe. ACP can initiate a login or
// open a billable session, so every prompt in this suite uses the stub.
const real = process.env.AGETOR_ROVO_REAL_BIN;
test.skipIf(!real)("installed Rovo CLI answers the passive version probe", async () => {
  if (!real || !path.isAbsolute(real)) throw new Error("AGETOR_ROVO_REAL_BIN must be an absolute path");
  delete process.env.AGETOR_TEST_NO_REAL_AGENTS;
  const status = await checkHarness({ ...rovo, bin: real });
  expect(status.available).toBe(true);
  expect(status.version).toStartWith("Rovo CLI:");
  expect(status.loggedIn).toBeNull();
}, 12_000);
