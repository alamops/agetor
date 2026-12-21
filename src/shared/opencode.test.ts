import { describe, expect, test } from "bun:test";
import {
  OPENCODE_DEFAULT_MODEL,
  OPENCODE_SERVER_INPUT_ERROR,
  OPENCODE_SESSION_ID_RE,
  OPENCODE_VERSION_RE,
  disambiguateOpencodeLabels,
  effectiveOpencodeServer,
  formatOpencodeTurnBreadcrumb,
  opencodeChildrenDieWithTurn,
  opencodeMajor,
  opencodeModelArgs,
  opencodeProviderLabel,
  opencodeProviderOf,
  opencodeTransportFor,
  opencodeQuotaHint,
  opencodeResumeFailedStatusLine,
  opencodeTurnBreadcrumbPrefix,
  parseOpencodeServerInput,
  parseOpencodeTurnBreadcrumb,
} from "./opencode.ts";
import { importedSessionOf } from "./imported-session.ts";
import {
  AGENT_OPTIONS,
  AUTO_ENABLE_KINDS,
  CODE_PLAN_MODE,
  DEFAULT_MODEL,
  defaultModeFor,
  HARNESS_TEMPLATES,
  OPENCODE_SERVER_MODES,
  type ImportedClaudeSession,
  type ImportedOpencodeSession,
} from "./types.ts";

describe("opencodeMajor", () => {
  test("v2's `opencode v2.1.3` output is major 2", () => {
    expect(opencodeMajor("opencode v2.1.3")).toBe(2);
  });

  test("v1's bare `1.19.4` output is major 1", () => {
    expect(opencodeMajor("1.19.4")).toBe(1);
  });

  test("any major at or above 2 is 2; below 2 is 1", () => {
    expect(opencodeMajor("2.0.0")).toBe(2);
    expect(opencodeMajor("3.4.5")).toBe(2);
    expect(opencodeMajor("10.0.1")).toBe(2);
    expect(opencodeMajor("0.9.9")).toBe(1);
    expect(opencodeMajor("1.0.0")).toBe(1);
  });

  test("the triple is found anywhere in the string, including after a newline", () => {
    expect(opencodeMajor("opencode version:\n  1.19.4\n")).toBe(1);
    expect(opencodeMajor("v1.2.3-beta")).toBe(1);
  });

  test("unparseable, empty, null and undefined versions are 2", () => {
    expect(opencodeMajor("garbage")).toBe(2);
    expect(opencodeMajor("1.2")).toBe(2);
    expect(opencodeMajor("")).toBe(2);
    expect(opencodeMajor(null)).toBe(2);
    expect(opencodeMajor(undefined)).toBe(2);
  });

  test("OPENCODE_VERSION_RE is unanchored (A2)", () => {
    expect(OPENCODE_VERSION_RE.exec("opencode v2.1.3")?.slice(1)).toEqual(["2", "1", "3"]);
  });
});

describe("effectiveOpencodeServer", () => {
  test("v1 always yields null, whatever the mode or home", () => {
    expect(effectiveOpencodeServer({ mode: "shared", harnessHome: null, major: 1 })).toBeNull();
    expect(effectiveOpencodeServer({ mode: "standalone", harnessHome: null, major: 1 })).toBeNull();
    expect(effectiveOpencodeServer({ mode: "shared", harnessHome: "/h", major: 1 })).toBeNull();
    expect(effectiveOpencodeServer({ mode: "standalone", harnessHome: "/h", major: 1 })).toBeNull();
  });

  test("v2 with a harness home is always standalone", () => {
    expect(effectiveOpencodeServer({ mode: "shared", harnessHome: "/h", major: 2 })).toBe("standalone");
    expect(effectiveOpencodeServer({ mode: "standalone", harnessHome: "/h", major: 2 })).toBe("standalone");
  });

  test("v2 without a home follows the task's mode", () => {
    expect(effectiveOpencodeServer({ mode: "shared", harnessHome: null, major: 2 })).toBe("shared");
    expect(effectiveOpencodeServer({ mode: "standalone", harnessHome: null, major: 2 })).toBe("standalone");
  });

  test("an empty or blank home counts as no home", () => {
    expect(effectiveOpencodeServer({ mode: "shared", harnessHome: "", major: 2 })).toBe("shared");
    expect(effectiveOpencodeServer({ mode: "shared", harnessHome: "  ", major: 2 })).toBe("shared");
  });
});

describe("opencodeModelArgs", () => {
  for (const major of [1, 2] as const) {
    test(`v${major}: the sentinel and a null model pass no -m, whatever the effort`, () => {
      for (const effort of [null, "auto", "high"]) {
        expect(opencodeModelArgs({ model: OPENCODE_DEFAULT_MODEL, effort, major })).toEqual([]);
        expect(opencodeModelArgs({ model: null, effort, major })).toEqual([]);
        expect(opencodeModelArgs({ model: "", effort, major })).toEqual([]);
      }
    });

    test(`v${major}: a null or auto effort passes only -m`, () => {
      expect(opencodeModelArgs({ model: "opencode/big-pickle", effort: null, major })).toEqual(["-m", "opencode/big-pickle"]);
      expect(opencodeModelArgs({ model: "opencode/big-pickle", effort: "auto", major })).toEqual(["-m", "opencode/big-pickle"]);
      expect(opencodeModelArgs({ model: "opencode/big-pickle", effort: "", major })).toEqual(["-m", "opencode/big-pickle"]);
    });
  }

  test("v2 carries the variant in the model id", () => {
    expect(opencodeModelArgs({ model: "opencode/deepseek-v4.1-flash-free", effort: "high", major: 2 }))
      .toEqual(["-m", "opencode/deepseek-v4.1-flash-free#high"]);
    expect(opencodeModelArgs({ model: "anthropic/claude-x", effort: "thinking", major: 2 }))
      .toEqual(["-m", "anthropic/claude-x#thinking"]);
  });

  test("v1 passes the variant as --variant", () => {
    expect(opencodeModelArgs({ model: "opencode/deepseek-v4.1-flash-free", effort: "high", major: 1 }))
      .toEqual(["-m", "opencode/deepseek-v4.1-flash-free", "--variant", "high"]);
  });
});

describe("parseOpencodeServerInput", () => {
  test("absent passes through as undefined", () => {
    expect(parseOpencodeServerInput(undefined)).toBeUndefined();
  });

  test("valid values pass as themselves", () => {
    expect(parseOpencodeServerInput("shared")).toBe("shared");
    expect(parseOpencodeServerInput("standalone")).toBe("standalone");
  });

  test("anything else is the route's 400 error", () => {
    for (const v of [null, "", "Shared", "private", 1, true, {}, []]) {
      expect(parseOpencodeServerInput(v)).toEqual({ error: OPENCODE_SERVER_INPUT_ERROR });
    }
    expect(OPENCODE_SERVER_INPUT_ERROR).toBe("opencodeServer must be one of shared, standalone");
  });
});

describe("turn breadcrumb (D-19)", () => {
  test("format → parse round-trips the CLI line and effective server", () => {
    for (const [major, server] of [[2, "shared"], [2, "standalone"], [2, "agetor"], [1, null]] as const) {
      const line = formatOpencodeTurnBreadcrumb({ major, server, modelLabel: "OpenCode default", effort: "auto", mode: "auto" });
      expect(line.startsWith(opencodeTurnBreadcrumbPrefix(major))).toBe(true);
      expect(parseOpencodeTurnBreadcrumb(line)).toEqual({ major, server });
    }
    expect(formatOpencodeTurnBreadcrumb({ major: 1, server: null, modelLabel: "M", effort: "high", mode: "plan" }))
      .toBe("opencode 1.x · server=n/a · model=M · effort=high · mode=plan");
  });

  test("an agetor-server turn formats and parses; old lines still parse exactly as before", () => {
    expect(formatOpencodeTurnBreadcrumb({ major: 2, server: "agetor", modelLabel: "M", effort: "auto", mode: "ask" }))
      .toBe("opencode 2.x · server=agetor · model=M · effort=auto · mode=ask");
    expect(parseOpencodeTurnBreadcrumb("opencode 2.x · server=agetor · model=M · effort=auto · mode=ask")).toEqual({ major: 2, server: "agetor" });
    expect(parseOpencodeTurnBreadcrumb("opencode 2.x · server=agetor")).toEqual({ major: 2, server: "agetor" });
    expect(parseOpencodeTurnBreadcrumb("opencode 2.x · server=shared · model=M · effort=auto · mode=auto")).toEqual({ major: 2, server: "shared" });
    expect(parseOpencodeTurnBreadcrumb("opencode 2.x · server=standalone · model=M")).toEqual({ major: 2, server: "standalone" });
    expect(parseOpencodeTurnBreadcrumb("opencode 1.x · server=n/a · model=M · effort=high · mode=plan")).toEqual({ major: 1, server: null });
    expect(parseOpencodeTurnBreadcrumb("opencode 2.x · server=agetorx · model=x")).toBeNull();
  });

  test("anything else parses as null", () => {
    for (const t of [null, undefined, "", "OpenCode subagent \"x\" stopped", "opencode 3.x · server=shared", "opencode 2.x · server=sharedish", "opencode 2.x · server=bogus · model=x"]) {
      expect(parseOpencodeTurnBreadcrumb(t)).toBeNull();
    }
  });

  test("only a v2 Shared turn's children can outlive it", () => {
    expect(opencodeChildrenDieWithTurn({ major: 1, server: null })).toBe(true);
    expect(opencodeChildrenDieWithTurn({ major: 2, server: "standalone" })).toBe(true);
    expect(opencodeChildrenDieWithTurn({ major: 2, server: "shared" })).toBe(false);
  });

  test("an agetor-server turn's children outlive it (server-owned)", () => {
    expect(opencodeChildrenDieWithTurn({ major: 2, server: "agetor" })).toBe(false);
  });
});

describe("opencodeTransportFor", () => {
  test("v1 always runs `opencode run`, whatever the env says", () => {
    expect(opencodeTransportFor({ version: "1.19.4" })).toBe("run");
    expect(opencodeTransportFor({ version: "1.19.4", transportEnv: "server" })).toBe("run");
  });

  test("v2 and an unparseable, empty or missing version take the server", () => {
    expect(opencodeTransportFor({ version: "opencode v2.1.3" })).toBe("server");
    expect(opencodeTransportFor({ version: "garbage" })).toBe("server");
    expect(opencodeTransportFor({ version: "" })).toBe("server");
    expect(opencodeTransportFor({ version: null })).toBe("server");
    expect(opencodeTransportFor({ version: undefined, transportEnv: null })).toBe("server");
  });

  test("AGETOR_OPENCODE_TRANSPORT=run (trimmed, any case) forces `run` on v2", () => {
    for (const env of ["run", "RUN", " run ", "Run\n"]) {
      expect(opencodeTransportFor({ version: "2.1.3", transportEnv: env })).toBe("run");
    }
  });

  test("any other env value leaves v2 on the server", () => {
    for (const env of ["server", "", "  ", "running", "1", null, undefined]) {
      expect(opencodeTransportFor({ version: "2.1.3", transportEnv: env })).toBe("server");
    }
  });
});

describe("opencode constants and tables", () => {
  test("the sentinel is the default model, the only curated row, pinned, and slash-free", () => {
    expect(OPENCODE_DEFAULT_MODEL).toBe("opencode-default");
    expect(DEFAULT_MODEL.opencode).toBe(OPENCODE_DEFAULT_MODEL);
    expect(AGENT_OPTIONS.opencode.models).toHaveLength(1);
    expect(AGENT_OPTIONS.opencode.models[0]).toMatchObject({ id: OPENCODE_DEFAULT_MODEL, label: "OpenCode default", pinned: true });
    expect(OPENCODE_DEFAULT_MODEL).not.toContain("/");
    expect(OPENCODE_DEFAULT_MODEL).not.toBe("default");
  });

  test("modes are Auto, Ask then Plan (Auto the default); efforts are just Model default", () => {
    expect(AGENT_OPTIONS.opencode.modes.map((m) => m.id)).toEqual(["auto", "ask", "plan"]);
    expect(defaultModeFor("opencode")).toBe("auto");
    expect(CODE_PLAN_MODE.opencode).toEqual({ code: "auto", plan: "plan" });
    for (const m of AGENT_OPTIONS.opencode.modes) expect(m.hint).not.toMatch(/--[a-z]/);
    expect(AGENT_OPTIONS.opencode.efforts.map((e) => e.id)).toEqual(["auto"]);
  });

  test("OPENCODE_SERVER_MODES lists both modes, shared first", () => {
    expect([...OPENCODE_SERVER_MODES]).toEqual(["shared", "standalone"]);
  });

  test("AUTO_ENABLE_KINDS is exactly antigravity, codex, cursor, gemini, fx, opencode and rovo", () => {
    expect([...AUTO_ENABLE_KINDS].sort()).toEqual(["antigravity", "codex", "cursor", "fx", "gemini", "opencode", "rovo"]);
  });

  test("the additional-OpenCode template suggests opencode-2 under the data dir", () => {
    const t = HARNESS_TEMPLATES.find((x) => x.id === "opencode-additional");
    expect(t).toMatchObject({
      kind: "opencode",
      label: "Additional OpenCode",
      suggestedHarnessId: "opencode-2",
      home: "{dataDir}/harnesses/opencode-2",
      bin: null,
      env: {},
    });
  });

  test("OPENCODE_SESSION_ID_RE matches OpenCode ids and not Claude uuids", () => {
    expect(OPENCODE_SESSION_ID_RE.test("ses_2a1b3c4dFFee")).toBe(true);
    expect(OPENCODE_SESSION_ID_RE.test("0f8c2a4e-1b2c-4d5e-8f9a-0b1c2d3e4f5a")).toBe(false);
  });
});

describe("importedSessionOf", () => {
  const claude: ImportedClaudeSession = {
    sessionId: "0f8c2a4e-1b2c-4d5e-8f9a-0b1c2d3e4f5a",
    gitBranch: null,
    importedAt: 1,
    configDir: "/c",
    status: "ready",
    backfillOffset: 0,
    error: null,
  };
  const opencode: ImportedOpencodeSession = {
    sessionId: "ses_abc",
    harnessId: "opencode",
    directory: "/repo",
    importedAt: 2,
    status: "failed",
    error: "export failed",
  };

  test("null when neither is set (absent, null or undefined)", () => {
    expect(importedSessionOf({})).toBeNull();
    expect(importedSessionOf({ importedClaude: null, importedOpencode: null })).toBeNull();
  });

  test("a Claude import", () => {
    expect(importedSessionOf({ importedClaude: claude })).toEqual({
      kind: "claude-code",
      sessionId: claude.sessionId,
      status: "ready",
      error: null,
    });
  });

  test("an OpenCode import", () => {
    expect(importedSessionOf({ importedClaude: null, importedOpencode: opencode })).toEqual({
      kind: "opencode",
      sessionId: "ses_abc",
      status: "failed",
      error: "export failed",
    });
  });

  test("Claude wins if both are set", () => {
    expect(importedSessionOf({ importedClaude: claude, importedOpencode: opencode })?.kind).toBe("claude-code");
  });
});

describe("OpenCode provider labels", () => {
  test("opencodeProviderOf / opencodeProviderLabel", () => {
    expect(opencodeProviderOf("opencode-go/deepseek-v4.1-flash")).toBe("opencode-go");
    expect(opencodeProviderOf(OPENCODE_DEFAULT_MODEL)).toBeNull();
    expect(opencodeProviderOf("/x")).toBeNull();
    expect(opencodeProviderLabel("opencode")).toBe("OpenCode Zen");
    expect(opencodeProviderLabel("opencode-go")).toBe("OpenCode Go");
    expect(opencodeProviderLabel("anthropic")).toBe("anthropic");
  });

  test("disambiguateOpencodeLabels: a name shared across providers gets the provider; unique names, ids, order and efforts stay", () => {
    const out = disambiguateOpencodeLabels([
      { id: "opencode-go/deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash", efforts: ["max"] },
      { id: "opencode/big-pickle", label: "Big Pickle", efforts: [] },
      { id: "opencode/deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash", efforts: ["max"] },
      { id: "openrouter/deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash" },
      { id: "anthropic/claude-x" },
    ]);
    expect(out).toEqual([
      { id: "opencode-go/deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash (OpenCode Go)", efforts: ["max"] },
      { id: "opencode/big-pickle", label: "Big Pickle", efforts: [] },
      { id: "opencode/deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash (OpenCode Zen)", efforts: ["max"] },
      { id: "openrouter/deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash (openrouter)" },
      { id: "anthropic/claude-x" },
    ]);
  });

  test("disambiguateOpencodeLabels: two ids of one provider sharing a name fall back to the id", () => {
    expect(disambiguateOpencodeLabels([
      { id: "p/a", label: "Same" },
      { id: "p/b", label: "Same" },
      { id: "q/c", label: "Same" },
    ]).map((m) => m.label)).toEqual(["Same (p/a)", "Same (p/b)", "Same (q)"]);
  });

  test("opencodeQuotaHint: only for an out-of-balance error", () => {
    const zen = "opencode/deepseek-v4.1-flash";
    expect(opencodeQuotaHint({ type: "provider.quota", status: 402 }, "Upstream request failed: Insufficient account funds", zen))
      .toContain("opencode-go/");
    expect(opencodeQuotaHint({ status: 402 }, "x", zen)).not.toBeNull();
    expect(opencodeQuotaHint(null, "Insufficient funds", zen)).not.toBeNull();
    // an effort variant on a Zen model id is still Zen
    expect(opencodeQuotaHint({ status: 402 }, "x", `${zen}#high`)).not.toBeNull();
    expect(opencodeQuotaHint({ type: "provider.free-limit", status: 429 }, "Free usage limit reached.", zen)).toBeNull();
    expect(opencodeQuotaHint({ type: "unknown" }, "File not found", zen)).toBeNull();
  });

  test("opencodeQuotaHint: a Go model or a BYOK provider gets no hint (switching to Go would be wrong advice)", () => {
    const quota = { type: "provider.quota", status: 402 };
    const msg = "Upstream request failed: Insufficient account funds";
    expect(opencodeQuotaHint(quota, msg, "opencode-go/deepseek-v4.1-flash")).toBeNull();
    expect(opencodeQuotaHint(quota, msg, "anthropic/claude-sonnet-5")).toBeNull();
    expect(opencodeQuotaHint(quota, msg, "openrouter/some/model")).toBeNull();
    // the provider decides even when the error text names Zen
    expect(opencodeQuotaHint(quota, "OpenCode Zen: insufficient funds", "anthropic/claude-sonnet-5")).toBeNull();
  });

  test("opencodeQuotaHint: an unknown model hints only when the error text itself names Zen", () => {
    const quota = { type: "provider.quota", status: 402 };
    for (const model of [undefined, null, "", "opencode-default"]) {
      expect(opencodeQuotaHint(quota, "Upstream request failed: Insufficient account funds", model)).toBeNull();
      expect(opencodeQuotaHint(quota, "OpenCode Zen: insufficient funds", model)).not.toBeNull();
      expect(opencodeQuotaHint(quota, "model opencode/big-pickle has insufficient funds", model)).not.toBeNull();
      // a Go model id in the text is not Zen
      expect(opencodeQuotaHint(quota, "model opencode-go/x has insufficient funds", model)).toBeNull();
    }
  });

  test("opencodeResumeFailedStatusLine: the D-9 line names the first 8 chars of the session id", () => {
    expect(opencodeResumeFailedStatusLine("ses_e8250f036ffepNNRrhaD7yBOwE"))
      .toBe("couldn't resume OpenCode session ses_e825… — starting a fresh session");
  });
});
