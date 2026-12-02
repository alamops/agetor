import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as gate from "./antigravity-gate.ts";
import {
  AGY_INTERNAL_FLAGS,
  ANTIGRAVITY_GOOGLE_DEFAULT_MODE,
  ANTIGRAVITY_SIGN_IN_HINT,
  ANTIGRAVITY_TERMS_URL,
  antigravityAcpModeId,
  antigravityCodePlanModes,
  antigravityDefaultMode,
  antigravitySignInClass,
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

describe("modes", () => {
  test("the class default: agy's auto on a Google account, Full access on a key or Enterprise", () => {
    expect(ANTIGRAVITY_GOOGLE_DEFAULT_MODE).toBe("auto");
    expect(antigravityDefaultMode("google-account")).toBe("auto");
    expect(antigravityDefaultMode("api-key")).toBe("yolo");
    expect(antigravityDefaultMode("enterprise")).toBe("yolo");
  });
  test("Code is the class default and Plan is agy's plan mode", () => {
    expect(antigravityCodePlanModes("google-account")).toEqual({ code: "auto", plan: "plan" });
    expect(antigravityCodePlanModes("api-key")).toEqual({ code: "yolo", plan: "plan" });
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

describe("constants", () => {
  test("internal flags, sign-in hint and the terms link", () => {
    expect(AGY_INTERNAL_FLAGS).toEqual([
      "--override_user_agent_name",
      "--cloud_code_endpoint",
      "--use_stubby_auth",
      "--is_google3_workspace",
      "--worker",
    ]);
    expect(ANTIGRAVITY_SIGN_IN_HINT).toContain("agy acp --login");
    expect(ANTIGRAVITY_TERMS_URL).toBe("https://antigravity.google/terms/");
  });
});

describe("the module's surface", () => {
  // The module decides no refusal: an export added here that does would be a
  // second gate beside the server's secrets rules.
  test("exports exactly the sign-in class and mode helpers", () => {
    expect(Object.keys(gate).sort()).toEqual([
      "AGY_INTERNAL_FLAGS",
      "ANTIGRAVITY_GOOGLE_DEFAULT_MODE",
      "ANTIGRAVITY_SIGN_IN_HINT",
      "ANTIGRAVITY_TERMS_URL",
      "antigravityAcpModeId",
      "antigravityCodePlanModes",
      "antigravityDefaultMode",
      "antigravitySignInClass",
    ]);
  });
});

describe("no runtime import from either process", () => {
  test("the module imports types only", () => {
    const src = readFileSync(new URL("./antigravity-gate.ts", import.meta.url), "utf8");
    const imports = src.split("\n").filter((l) => /^import\s/.test(l));
    expect(imports.length).toBeGreaterThan(0);
    for (const l of imports) {
      expect(l).toMatch(/^import type /);
      expect(l).not.toMatch(/src\/(bun|mainview)|\.\.\/(bun|mainview)/);
    }
  });
});
