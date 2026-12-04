import { describe, expect, test } from "bun:test";
import { antigravityClassOf, antigravityCodePlan, antigravityStartMode } from "./antigravity-ui.ts";

const builtin = { kind: "antigravity" as const, home: null, env: {} };
const keyed = { kind: "antigravity" as const, home: "/h", env: { GEMINI_API_KEY: "k" } };

describe("antigravity-ui", () => {
  test("class: Antigravity only; the server-derived field covers a withheld env", () => {
    expect(antigravityClassOf(builtin)).toBe("google-account");
    expect(antigravityClassOf(keyed)).toBe("api-key");
    expect(antigravityClassOf({ kind: "cursor", home: "/h", env: { GEMINI_API_KEY: "k" } })).toBeNull();
    expect(antigravityClassOf(null)).toBeNull();
    expect(antigravityClassOf({ ...builtin, home: "/h", env: {}, antigravitySignIn: "api-key" })).toBe("api-key");
  });

  test("start mode: Auto on a Google account, Full access on a key class, the fallback elsewhere", () => {
    expect(antigravityStartMode("google-account", "x")).toBe("auto");
    expect(antigravityStartMode("api-key", "x")).toBe("yolo");
    expect(antigravityStartMode("enterprise", "x")).toBe("yolo");
    expect(antigravityStartMode(null, "bypass")).toBe("bypass");
  });

  test("Code/Plan targets per class", () => {
    expect(antigravityCodePlan("google-account", { code: "c", plan: "p" })).toEqual({ code: "auto", plan: "plan" });
    expect(antigravityCodePlan("api-key", { code: "c", plan: "p" })).toEqual({ code: "yolo", plan: "plan" });
    expect(antigravityCodePlan(null, { code: "c", plan: "p" })).toEqual({ code: "c", plan: "p" });
  });
});
