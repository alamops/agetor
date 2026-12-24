// The core side of the `claude-sdk` launch (docs/plans/agent-host-claude-sdk.md §3.6, P21): what
// `buildClaudeLaunch` produces for each row of the launch-options table, and the small readers it uses.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { snapshotTestEnv, rmTestRoot } from "./test-data-dir.ts";

const ROOT = mkdtempSync(path.join(tmpdir(), "csdkopt-"));
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");

const {
  CREW_LEAD_CLAUDE_TOOLS,
  ClaudeLaunchError,
  buildClaudeLaunch,
  claudeLimits,
  claudeVersionAtLeast,
  claudeVersionOlderThan,
  parseClaudeExtraArgs,
  parseClaudeVersion,
  resolveClaudeConfigDir,
  toSdkPermissionMode,
} = await import("./claude-sdk-options.ts");

afterAll(() => {
  rmTestRoot(ROOT, path.join(ROOT, "data"));
  restoreEnv();
});

const base = {
  mode: "auto" as string | null,
  model: "claude-opus-5-5",
  effort: "high" as string | null,
  session: { id: "11111111-1111-4111-8111-111111111111", resume: false },
  configDir: "/cfg",
  claudeBin: "/usr/local/bin/claude",
  claudeVersion: "2.1.339",
};

describe("buildClaudeLaunch, row by row of plan §3.6", () => {
  test("model and effort are launch options, never the effort environment variable", () => {
    const l = buildClaudeLaunch(base);
    expect(l).toMatchObject({ v: 1, model: "claude-opus-5-5", effort: "high" });
    // the variable is listed for deletion: an inherited value would pin the effort and stop applyFlagSettings
    expect(l.unsetEnv).toContain("CLAUDE_CODE_EFFORT_LEVEL");
    expect(buildClaudeLaunch({ ...base, effort: null }).unsetEnv).not.toContain("CLAUDE_CODE_EFFORT_LEVEL");
    expect(buildClaudeLaunch({ ...base, effort: null }).effort).toBeUndefined();
  });

  test("auto, acceptEdits and plan keep their own permission mode; ask is `default`, always passed", () => {
    for (const mode of ["auto", "acceptEdits", "plan"]) {
      expect(buildClaudeLaunch({ ...base, mode })).toMatchObject({ permissionMode: mode, allowDangerouslySkipPermissions: false });
    }
    expect(buildClaudeLaunch({ ...base, mode: "ask" })).toMatchObject({ permissionMode: "default", allowDangerouslySkipPermissions: false });
    expect(buildClaudeLaunch({ ...base, mode: null })).toMatchObject({ permissionMode: "auto" });
  });

  test("bypass is bypassPermissions plus allowDangerouslySkipPermissions, and nothing else gets the flag", () => {
    expect(buildClaudeLaunch({ ...base, mode: "bypass" })).toMatchObject({ permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true });
    for (const mode of ["ask", "auto", "acceptEdits", "plan"]) {
      expect(buildClaudeLaunch({ ...base, mode }).allowDangerouslySkipPermissions).toBe(false);
    }
  });

  test("an unknown mode is refused, not passed on", () => {
    expect(() => buildClaudeLaunch({ ...base, mode: "yolo" })).toThrow(ClaudeLaunchError);
  });

  test("a new conversation is sessionId; a resumed one is resume (never both)", () => {
    const fresh = buildClaudeLaunch(base);
    expect(fresh.sessionId).toBe(base.session.id);
    expect(fresh.resume).toBeUndefined();
    const resumed = buildClaudeLaunch({ ...base, session: { id: "22222222-2222-4222-8222-222222222222", resume: true } });
    expect(resumed.resume).toBe("22222222-2222-4222-8222-222222222222");
    expect(resumed.sessionId).toBeUndefined();
  });

  test("one --add-dir per repository is additionalDirectories", () => {
    expect(buildClaudeLaunch({ ...base, extraDirectories: ["/a", "/b"] }).additionalDirectories).toEqual(["/a", "/b"]);
    expect(buildClaudeLaunch(base).additionalDirectories).toEqual([]);
  });

  test("the pipeline MCP file is extraArgs mcp-config (P11) and its tools are allowedTools", () => {
    const l = buildClaudeLaunch({ ...base, pipelineMcp: { configPath: "/p/mcp.json", allowedTools: ["mcp__pipeline__delegate"] } });
    expect(l.extraArgs).toEqual({ "mcp-config": "/p/mcp.json" });
    expect(l.allowedTools).toEqual(["mcp__pipeline__delegate"]);
    expect(buildClaudeLaunch(base).extraArgs).toEqual({});
    expect(buildClaudeLaunch(base).allowedTools).toEqual([]);
  });

  test("fast mode is settings.fastMode only when asked", () => {
    expect(buildClaudeLaunch({ ...base, fast: true }).settings.fastMode).toBe(true);
    expect("fastMode" in buildClaudeLaunch(base).settings).toBe(false);
  });

  test("the interactive defaults are the user's, project's and local settings", () => {
    expect(buildClaudeLaunch(base).settingSources).toEqual(["user", "project", "local"]);
  });

  test("AGETOR_CLAUDE_ARGS is parsed into extraArgs", () => {
    const l = buildClaudeLaunch({ ...base, claudeArgs: "--max-turns 5 --verbose --foo=bar" });
    expect(l.extraArgs).toEqual({ "max-turns": "5", verbose: null, foo: "bar" });
  });

  test("AGETOR_CLAUDE_ARGS that cannot be passed is refused, never dropped", () => {
    for (const raw of ["--bare", "-p", "stray", "--print", "--output-format json", "--input-format=stream-json"]) {
      expect(() => buildClaudeLaunch({ ...base, claudeArgs: raw })).toThrow(ClaudeLaunchError);
    }
    expect(() => buildClaudeLaunch({ ...base, claudeArgs: "--mcp-config /x", pipelineMcp: { configPath: "/p", allowedTools: [] } })).toThrow(/this launch sets itself/);
    // without a pipeline step the user's --mcp-config is theirs
    expect(buildClaudeLaunch({ ...base, claudeArgs: "--mcp-config /x" }).extraArgs).toEqual({ "mcp-config": "/x" });
  });

  test("a project's orchestrator gets its own tools and servers only, whatever AGETOR_CLAUDE_ARGS adds", () => {
    const l = buildClaudeLaunch({ ...base, claudeArgs: "--tools Bash --allowedTools Bash Write", tools: CREW_LEAD_CLAUDE_TOOLS });
    expect(l.tools).toEqual(["Read", "Grep", "Glob", "AskUserQuestion"]);
    expect(l.extraArgs).toEqual({ "strict-mcp-config": null });
    expect("tools" in buildClaudeLaunch(base)).toBe(false);
  });

  test("flags the launch owns are refused in AGETOR_CLAUDE_ARGS with a message that says so", () => {
    for (const flag of ["--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "--permission-mode plan", "--settings {}", "--resume abc", "--session-id abc", "--add-dir /x", "--add-dir=/x"]) {
      expect(() => buildClaudeLaunch({ ...base, claudeArgs: flag }), flag).toThrow(/Agetor sets that itself/);
    }
    // a flag that is not owned still passes
    expect(buildClaudeLaunch({ ...base, claudeArgs: "--max-turns 2" }).extraArgs).toEqual({ "max-turns": "2" });
  });

  test("an inherited CLAUDE_CODE_ENTRYPOINT is always deleted from claude's environment (the SDK sets it only when absent)", () => {
    expect(buildClaudeLaunch(base).unsetEnv).toContain("CLAUDE_CODE_ENTRYPOINT");
    expect(buildClaudeLaunch({ ...base, configDir: null, effort: null }).unsetEnv).toContain("CLAUDE_CODE_ENTRYPOINT");
  });

  test("the claude binary and version travel with the launch", () => {
    expect(buildClaudeLaunch(base)).toMatchObject({ claudeBin: "/usr/local/bin/claude", claudeVersion: "2.1.339" });
  });
});

describe("CLAUDE_CONFIG_DIR pin rules (key deleted from env when it must be unset)", () => {
  test("the harness pin wins, then its env map, then this process; with none the key is unset", () => {
    expect(resolveClaudeConfigDir({ pin: "/pin", envMapValue: "/map", processValue: "/proc" })).toBe("/pin");
    expect(resolveClaudeConfigDir({ pin: null, envMapValue: "/map", processValue: "/proc" })).toBe("/map");
    expect(resolveClaudeConfigDir({ pin: null, envMapValue: " ", processValue: "/proc" })).toBe("/proc");
    expect(resolveClaudeConfigDir({ pin: "", processValue: "" })).toBeNull();
    expect(resolveClaudeConfigDir({ pin: null })).toBeNull();
  });

  test("a launch with no pin lists CLAUDE_CONFIG_DIR for deletion; one with a pin does not", () => {
    expect(buildClaudeLaunch({ ...base, configDir: null }).unsetEnv).toContain("CLAUDE_CONFIG_DIR");
    expect(buildClaudeLaunch({ ...base, configDir: "/cfg" }).unsetEnv).not.toContain("CLAUDE_CONFIG_DIR");
  });
});

describe("no time limits (P21, §7.8)", () => {
  test("both command limits are 2147483647 in settings.env", () => {
    expect(buildClaudeLaunch(base).settings.env).toEqual({ BASH_DEFAULT_TIMEOUT_MS: "2147483647", BASH_MAX_TIMEOUT_MS: "2147483647" });
    expect(claudeLimits.commandLimitMs).toBe(2147483647);
    expect(claudeLimits.maxImageBytes).toBe(3_750_000); // raw bytes: 5 MB of base64
  });

  test("not set for a claude known to be older than 2.1.285, nor when background tasks are disabled; set when the version is unknown", () => {
    expect(buildClaudeLaunch({ ...base, claudeVersion: "2.1.284" }).settings.env).toBeUndefined();
    expect(buildClaudeLaunch({ ...base, claudeVersion: "2.1.284" }).foregroundToBackgroundMs).toBeNull();
    expect(buildClaudeLaunch({ ...base, claudeVersion: "2.1.285" }).settings.env).toBeDefined();
    expect(buildClaudeLaunch({ ...base, claudeVersion: "2.1.339 (Claude Code)" }).settings.env).toBeDefined();
    expect(buildClaudeLaunch({ ...base, claudeVersion: null }).settings.env).toBeDefined();
    const disabled = buildClaudeLaunch({ ...base, backgroundTasksDisabled: true });
    expect(disabled.settings.env).toBeUndefined();
    expect(disabled.foregroundToBackgroundMs).toBeNull();
  });

  test("a foreground command moves after 2 minutes, or after the user's own BASH_DEFAULT_TIMEOUT_MS", () => {
    expect(buildClaudeLaunch(base).foregroundToBackgroundMs).toBe(120_000);
    expect(buildClaudeLaunch({ ...base, userBashDefaultTimeoutMs: 45_000 }).foregroundToBackgroundMs).toBe(45_000);
    expect(buildClaudeLaunch({ ...base, userBashDefaultTimeoutMs: 0 }).foregroundToBackgroundMs).toBe(120_000);
    expect(claudeLimits.foregroundToBackgroundMs).toBe(120_000);
  });
});

describe("version helpers", () => {
  test("a version is read out of claude's --version text", () => {
    expect(parseClaudeVersion("2.1.339 (Claude Code)")).toEqual([2, 1, 339]);
    expect(parseClaudeVersion("nope")).toBeNull();
    expect(parseClaudeVersion(null)).toBeNull();
  });

  test("at-least and older-than agree, and an unknown version is neither", () => {
    expect(claudeVersionAtLeast("2.1.339", "2.1.339")).toBe(true);
    expect(claudeVersionAtLeast("2.2.0", "2.1.339")).toBe(true);
    expect(claudeVersionAtLeast("2.1.338", "2.1.339")).toBe(false);
    expect(claudeVersionOlderThan("2.1.338", "2.1.339")).toBe(true);
    expect(claudeVersionAtLeast(null, "2.1.339")).toBe(false);
    expect(claudeVersionOlderThan(null, "2.1.339")).toBe(false);
  });
});

describe("parseClaudeExtraArgs and toSdkPermissionMode", () => {
  test("a list flag may be written as several words", () => {
    expect(parseClaudeExtraArgs("--allowedTools Bash Edit --verbose").args).toEqual({ allowedTools: "Bash Edit", verbose: null });
  });

  test("agetor and claude mode ids both map", () => {
    expect(toSdkPermissionMode("ask")).toBe("default");
    expect(toSdkPermissionMode("bypass")).toBe("bypassPermissions");
    expect(toSdkPermissionMode("dontAsk")).toBe("dontAsk");
    expect(toSdkPermissionMode("nonsense")).toBeNull();
  });
});

describe("the launch hold (docs/plans/claude-mcp-plugins-parity.md §3.6)", () => {
  const hold = { settings: {}, strict: false, pending: [] };

  test("with no hold the launch is byte for byte what it was before holds existed", () => {
    // Both texts were written by the code before `extHold` was added.
    expect(JSON.stringify(buildClaudeLaunch(base))).toBe(
      '{"v":1,"permissionMode":"auto","allowDangerouslySkipPermissions":false,"additionalDirectories":[],"extraArgs":{},"allowedTools":[],"settings":{"env":{"BASH_DEFAULT_TIMEOUT_MS":"2147483647","BASH_MAX_TIMEOUT_MS":"2147483647"}},"settingSources":["user","project","local"],"claudeBin":"/usr/local/bin/claude","claudeVersion":"2.1.339","foregroundToBackgroundMs":120000,"unsetEnv":["CLAUDE_CODE_ENTRYPOINT","CLAUDE_CODE_EFFORT_LEVEL"],"sessionId":"11111111-1111-4111-8111-111111111111","model":"claude-opus-5-5","effort":"high"}',
    );
    const everything = {
      ...base,
      mode: "bypass",
      effort: null,
      configDir: null,
      session: { id: "22222222-2222-4222-8222-222222222222", resume: true },
      extraDirectories: ["/a"],
      fast: true,
      chrome: true,
      claudeArgs: "--max-turns 2",
      pipelineMcp: { configPath: "/p/mcp.json", allowedTools: ["mcp__pipeline__delegate"] },
      firstImages: ["/i.png"],
    };
    expect(JSON.stringify(buildClaudeLaunch(everything))).toBe(
      '{"v":1,"permissionMode":"bypassPermissions","allowDangerouslySkipPermissions":true,"additionalDirectories":["/a"],"extraArgs":{"max-turns":"2","chrome":null,"mcp-config":"/p/mcp.json"},"allowedTools":["mcp__pipeline__delegate"],"settings":{"fastMode":true,"env":{"BASH_DEFAULT_TIMEOUT_MS":"2147483647","BASH_MAX_TIMEOUT_MS":"2147483647"}},"settingSources":["user","project","local"],"claudeBin":"/usr/local/bin/claude","claudeVersion":"2.1.339","foregroundToBackgroundMs":120000,"unsetEnv":["CLAUDE_CODE_ENTRYPOINT","CLAUDE_CONFIG_DIR"],"resume":"22222222-2222-4222-8222-222222222222","model":"claude-opus-5-5","firstImages":["/i.png"]}',
    );
  });

  test("both lists go into settings beside what is there, as copies", () => {
    const settings = { disabledMcpjsonServers: ["docs", "db"], deniedMcpServers: [{ serverName: "claude.ai Example" }] };
    const l = buildClaudeLaunch({ ...base, fast: true, extHold: { ...hold, settings } });
    expect(l.settings).toEqual({ fastMode: true, env: { BASH_DEFAULT_TIMEOUT_MS: "2147483647", BASH_MAX_TIMEOUT_MS: "2147483647" }, ...settings });
    expect(l.extraArgs).toEqual({});
    expect("extHoldReason" in l).toBe(false);
    settings.disabledMcpjsonServers.push("later");
    settings.deniedMcpServers[0]!.serverName = "later";
    expect(l.settings.disabledMcpjsonServers).toEqual(["docs", "db"]);
    expect(l.settings.deniedMcpServers).toEqual([{ serverName: "claude.ai Example" }]);
  });

  test("a strict hold is the bare --strict-mcp-config flag with its reason, beside a pipeline step's own file", () => {
    const pipelineMcp = { configPath: "/p/mcp.json", allowedTools: [] };
    for (const reason of ["unreadable", "claude-too-old", "error"] as const) {
      const l = buildClaudeLaunch({ ...base, pipelineMcp, extHold: { ...hold, strict: true, reason } });
      expect(l.extraArgs).toEqual({ "mcp-config": "/p/mcp.json", "strict-mcp-config": null });
      expect(l.extHoldReason).toBe(reason);
    }
  });

  test("an AGETOR_CLAUDE_ARGS that already sets the flag is kept as written, strict or not", () => {
    const claudeArgs = "--strict-mcp-config=true";
    expect(buildClaudeLaunch({ ...base, claudeArgs, extHold: { ...hold, strict: true, reason: "error" } }).extraArgs).toEqual({ "strict-mcp-config": "true" });
    expect(buildClaudeLaunch({ ...base, claudeArgs, extHold: hold }).extraArgs).toEqual({ "strict-mcp-config": "true" });
  });

  test("the hold switched off holds nothing and only says so", () => {
    const { extHoldReason, ...rest } = buildClaudeLaunch({ ...base, extHold: { ...hold, reason: "switched-off" } });
    expect(extHoldReason).toBe("switched-off");
    expect(rest).toEqual(buildClaudeLaunch(base));
  });
});

describe("Claude in Chrome follows the user's own default", () => {
  test("on by default: the launch passes --chrome, as the terminal would connect it", () => {
    expect(buildClaudeLaunch({ ...base, chrome: true }).extraArgs).toMatchObject({ chrome: null });
  });

  test("off, or not said: no flag", () => {
    expect(buildClaudeLaunch(base).extraArgs).not.toHaveProperty("chrome");
    expect(buildClaudeLaunch({ ...base, chrome: false }).extraArgs).not.toHaveProperty("chrome");
  });

  test("the user's own --no-chrome or --chrome in AGETOR_CLAUDE_ARGS wins", () => {
    const off = buildClaudeLaunch({ ...base, chrome: true, claudeArgs: "--no-chrome" }).extraArgs;
    expect(off).toEqual({ "no-chrome": null });
    expect(buildClaudeLaunch({ ...base, chrome: false, claudeArgs: "--chrome" }).extraArgs).toEqual({ chrome: null });
  });
});
