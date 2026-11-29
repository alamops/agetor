import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  AGY_INTERNAL_FLAGS,
  ANTIGRAVITY_FAQ_URL,
  ANTIGRAVITY_LIMITS_LINE,
  ANTIGRAVITY_SIGN_IN_HINT,
  antigravityAcpModeId,
  antigravityAllowedModes,
  antigravityCodePlanModes,
  antigravityDefaultMode,
  antigravityGate,
  antigravityGateStatus,
  antigravitySignInClass,
  filterAntigravityModels,
  isGeminiModelId,
  type AntigravitySignInClass,
  type AntigravitySource,
} from "./antigravity-gate.ts";

const own = (env: Record<string, string>) => ({ kind: "antigravity" as const, home: "/tmp/agy-home", env });

describe("antigravitySignInClass", () => {
  test("the built-in row (no home) is a Google account whatever its env holds", () => {
    expect(antigravitySignInClass({ kind: "antigravity", home: null, env: { GEMINI_API_KEY: "k" } })).toBe(
      "google-account",
    );
    expect(antigravitySignInClass({ kind: "antigravity", home: null, env: { AGY_ADC_AUTH: "true" } })).toBe(
      "google-account",
    );
  });
  test("an own home with a key is api-key; blank key is a Google account", () => {
    expect(antigravitySignInClass(own({ GEMINI_API_KEY: "k" }))).toBe("api-key");
    expect(antigravitySignInClass(own({ GEMINI_API_KEY: "   " }))).toBe("google-account");
    expect(antigravitySignInClass(own({}))).toBe("google-account");
  });
  test("AGY_ADC_AUTH=true is enterprise, anything else is not", () => {
    expect(antigravitySignInClass(own({ AGY_ADC_AUTH: "true" }))).toBe("enterprise");
    expect(antigravitySignInClass(own({ AGY_ADC_AUTH: "false" }))).toBe("google-account");
    expect(antigravitySignInClass(own({ AGY_ADC_AUTH: "false", GEMINI_API_KEY: "k" }))).toBe("api-key");
  });
  test("both set → enterprise wins", () => {
    expect(antigravitySignInClass(own({ AGY_ADC_AUTH: "true", GEMINI_API_KEY: "k" }))).toBe("enterprise");
  });
  test("a blank home is no home", () => {
    expect(antigravitySignInClass({ kind: "antigravity", home: "  ", env: { GEMINI_API_KEY: "k" } })).toBe(
      "google-account",
    );
  });
  test("another kind is never a key class", () => {
    expect(antigravitySignInClass({ kind: "cursor", home: "/x", env: { GEMINI_API_KEY: "k" } })).toBe(
      "google-account",
    );
  });
});

describe("antigravityGate matrix", () => {
  const sources: AntigravitySource[] = ["person", "cli", "pipeline", "continuation", "recovery"];
  const classes: AntigravitySignInClass[] = ["google-account", "api-key", "enterprise"];
  const modes = [null, "ask", "askAll", "plan", "auto", "yolo", "bogus", ""];
  const models = [null, "gemini-4-neon", "gemini-pro-orchestrator-neon", "claude-opus-5-5", "gpt-oss-120b", ""];

  test("key classes pass everything", () => {
    for (const cls of ["api-key", "enterprise"] as const) {
      for (const source of sources) {
        for (const mode of modes) {
          for (const model of models) {
            expect(antigravityGate(cls, { source, mode, model })).toEqual({ ok: true });
          }
        }
      }
    }
  });

  test("Google: only a person passes, in the documented order", () => {
    for (const source of sources) {
      for (const mode of modes) {
        for (const model of models) {
          const r = antigravityGate("google-account", { source, mode, model });
          if (source !== "person") {
            expect(r).toMatchObject({ ok: false, code: "antigravity-person-only" });
          } else if (mode != null && !["ask", "askAll", "plan"].includes(mode)) {
            expect(r).toMatchObject({ ok: false, code: "antigravity-no-auto" });
          } else if (model != null && !model.startsWith("gemini-")) {
            expect(r).toMatchObject({ ok: false, code: "antigravity-gemini-only" });
          } else {
            expect(r).toEqual({ ok: true });
          }
        }
      }
    }
  });

  test("refusals carry a message and a fix line", () => {
    const r = antigravityGate("google-account", { source: "cli", mode: null, model: null });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.length).toBeGreaterThan(10);
      expect(r.fix.length).toBeGreaterThan(10);
    }
  });

  test("the status mapping", () => {
    expect(antigravityGateStatus("antigravity-person-only")).toBe(403);
    expect(antigravityGateStatus("antigravity-no-auto")).toBe(400);
    expect(antigravityGateStatus("antigravity-gemini-only")).toBe(400);
  });

  test("every class is covered by the matrix", () => {
    expect(classes).toHaveLength(3);
  });
});

describe("modes", () => {
  test("allowed modes and defaults per class", () => {
    expect(antigravityAllowedModes("google-account")).toEqual(["ask", "askAll", "plan"]);
    expect(antigravityAllowedModes("api-key")).toEqual(["ask", "askAll", "plan", "auto", "yolo"]);
    expect(antigravityDefaultMode("google-account")).toBe("ask");
    expect(antigravityDefaultMode("api-key")).toBe("yolo");
    expect(antigravityDefaultMode("enterprise")).toBe("yolo");
    expect(antigravityCodePlanModes("google-account")).toEqual({ code: "ask", plan: "plan" });
    expect(antigravityCodePlanModes("enterprise")).toEqual({ code: "yolo", plan: "plan" });
  });
  test("antigravityAcpModeId", () => {
    expect(antigravityAcpModeId("askAll")).toBe("default");
    expect(antigravityAcpModeId("ask")).toBe("accept-edits");
    expect(antigravityAcpModeId("plan")).toBe("plan");
    expect(antigravityAcpModeId("auto")).toBe("auto");
    expect(antigravityAcpModeId("yolo")).toBeNull();
    expect(antigravityAcpModeId("nope")).toBeNull();
  });
});

describe("models", () => {
  const rows = [{ id: "claude-opus-5-5" }, { id: "gemini-4-neon" }, { id: "gpt-oss-120b" }, { id: "gemini-3.1-pro" }];
  test("Google keeps only Gemini rows in input order; key classes keep all", () => {
    expect(filterAntigravityModels("google-account", rows).map((r) => r.id)).toEqual([
      "gemini-4-neon",
      "gemini-3.1-pro",
    ]);
    expect(filterAntigravityModels("api-key", rows)).toBe(rows);
  });
  test("isGeminiModelId", () => {
    expect(isGeminiModelId("gemini-4-neon")).toBe(true);
    expect(isGeminiModelId("claude-x")).toBe(false);
    expect(isGeminiModelId("")).toBe(false);
    expect(isGeminiModelId(null)).toBe(false);
    expect(isGeminiModelId(undefined)).toBe(false);
  });
});

describe("constants", () => {
  test("internal flags and copy", () => {
    expect(AGY_INTERNAL_FLAGS).toEqual([
      "--override_user_agent_name",
      "--cloud_code_endpoint",
      "--use_stubby_auth",
      "--is_google3_workspace",
      "--worker",
    ]);
    expect(ANTIGRAVITY_FAQ_URL).toMatch(/^https:\/\//);
    expect(ANTIGRAVITY_SIGN_IN_HINT).toContain("agy acp --login");
    expect(ANTIGRAVITY_LIMITS_LINE).toContain("Gemini");
  });
});

describe("no runtime import from either process", () => {
  test("the module imports types only", () => {
    const src = readFileSync(new URL("./antigravity-gate.ts", import.meta.url), "utf8");
    const imports = src.split("\n").filter((l) => /^import\s/.test(l));
    for (const l of imports) {
      expect(l).toMatch(/^import type /);
      expect(l).not.toMatch(/src\/(bun|mainview)|\.\.\/(bun|mainview)/);
    }
  });
});
