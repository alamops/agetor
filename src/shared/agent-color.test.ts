import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  AGENT_COLORS,
  agentColorCss,
  agentColorInputError,
  agentColorOf,
  derivedAgentColor,
  isAgentColor,
} from "./agent-color.ts";

describe("agent colours", () => {
  test("validation accepts palette keys, null and undefined only", () => {
    expect(agentColorInputError("blue")).toBeNull();
    expect(agentColorInputError(null)).toBeNull();
    expect(agentColorInputError(undefined)).toBeNull();
    expect(agentColorInputError("#ff0000")).toContain("color must be one of");
    expect(agentColorInputError(3)).toContain("color must be one of");
    expect(isAgentColor("Blue")).toBe(false);
  });

  test("a picked colour wins; otherwise the id decides, the same way every time", () => {
    expect(agentColorOf({ id: "x", color: "teal" })).toBe("teal");
    expect(agentColorOf({ id: "abc", color: null })).toBe(derivedAgentColor("abc"));
    expect(agentColorOf({ id: "abc", color: "not-a-colour" })).toBe(derivedAgentColor("abc"));
    expect(derivedAgentColor("abc")).toBe(derivedAgentColor("abc"));
    // A malformed snapshot without an id must not crash a card.
    expect(isAgentColor(agentColorOf({ id: undefined }))).toBe(true);
  });

  test("derived colours spread over the palette", () => {
    const seen = new Set(Array.from({ length: 200 }, (_, i) => derivedAgentColor(`profile-${i}`)));
    expect(seen.size).toBeGreaterThanOrEqual(AGENT_COLORS.length - 1);
  });

  test("css uses the theme variable, with optional alpha", () => {
    expect(agentColorCss("blue")).toBe("hsl(var(--agent-blue))");
    expect(agentColorCss("blue", 0.2)).toBe("hsl(var(--agent-blue) / 0.2)");
  });

  test("every palette colour has a CSS variable in both the light and dark theme", () => {
    const css = readFileSync(path.join(import.meta.dir, "../mainview/index.css"), "utf8");
    const darkAt = css.indexOf(".dark {");
    expect(darkAt).toBeGreaterThan(0);
    for (const c of AGENT_COLORS) {
      const re = new RegExp(`--agent-${c}:`, "g");
      const hits = [...css.matchAll(re)].map((m) => m.index!);
      expect(hits.some((i) => i < darkAt), `${c} in :root`).toBe(true);
      expect(hits.some((i) => i > darkAt), `${c} in .dark`).toBe(true);
    }
  });
});
