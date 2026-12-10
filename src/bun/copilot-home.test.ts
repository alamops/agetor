// Which Copilot home a turn and its readers use (copilot-home.ts), ported from the old tmux driver's test file
// (docs/plans/agent-host-claude-sdk.md T70).
import { test, expect, describe } from "bun:test";
import path from "node:path";
import { copilotHome } from "./copilot-home.ts";

describe("copilotHome", () => {
  const home = process.env.HOME ?? "";
  test("precedence: harness env > harness.home > process env > ~/.copilot", () => {
    expect(
      copilotHome({ harnessEnv: { COPILOT_HOME: "/env" }, harnessHome: "/home", processEnv: { COPILOT_HOME: "/proc" } }),
    ).toBe("/env");
    expect(copilotHome({ harnessHome: "/home", processEnv: { COPILOT_HOME: "/proc" } })).toBe("/home");
    expect(copilotHome({ processEnv: { COPILOT_HOME: "/proc" } })).toBe("/proc");
    expect(copilotHome({ processEnv: {} }).endsWith(path.join(".copilot"))).toBe(true);
  });

  test("blank values are skipped and a leading ~ is expanded", () => {
    expect(copilotHome({ harnessEnv: { COPILOT_HOME: "  " }, harnessHome: "", processEnv: { COPILOT_HOME: "/proc" } })).toBe("/proc");
    expect(copilotHome({ harnessHome: "~/alt", processEnv: {} })).toBe(path.join(home, "alt"));
    expect(copilotHome({ harnessEnv: null, harnessHome: null, processEnv: {} })).toBe(path.join(home, ".copilot"));
  });

  test("a harness env HOME moves the default and the ~ expansion, but never beats an explicit home", () => {
    expect(copilotHome({ harnessEnv: { HOME: "/alt-home" }, processEnv: {} })).toBe(path.join("/alt-home", ".copilot"));
    expect(copilotHome({ harnessEnv: { HOME: "/alt-home" }, harnessHome: "~/acct", processEnv: {} })).toBe(
      path.join("/alt-home", "acct"),
    );
    expect(copilotHome({ harnessEnv: { HOME: "/alt-home" }, processEnv: { COPILOT_HOME: "/proc" } })).toBe("/proc");
    expect(copilotHome({ harnessEnv: { HOME: "  " }, processEnv: {} })).toBe(path.join(home, ".copilot"));
  });
});
