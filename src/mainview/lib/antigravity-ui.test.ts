import { describe, expect, test } from "bun:test";
import {
  antigravityBlocksPipeline,
  antigravityClassOf,
  antigravityCodePlan,
  antigravityModelsFor,
  antigravityModesFor,
  antigravityPickFixLine,
  antigravityStartMode,
  pipelineSelectableProfiles,
  profileBlocksPipeline,
} from "./antigravity-ui.ts";
import { AGENT_OPTIONS } from "../../shared/types.ts";

const builtin = { kind: "antigravity" as const, home: null, env: {} };
const keyed = { kind: "antigravity" as const, home: "/h", env: { GEMINI_API_KEY: "k" } };
const modes = AGENT_OPTIONS.antigravity.modes;

describe("antigravity-ui", () => {
  test("class: Antigravity only; the server-derived field covers a withheld env", () => {
    expect(antigravityClassOf(builtin)).toBe("google-account");
    expect(antigravityClassOf(keyed)).toBe("api-key");
    expect(antigravityClassOf({ kind: "cursor", home: "/h", env: { GEMINI_API_KEY: "k" } })).toBeNull();
    expect(antigravityClassOf(null)).toBeNull();
    expect(antigravityClassOf({ ...builtin, home: "/h", env: {}, antigravitySignIn: "api-key" })).toBe("api-key");
  });

  test("a Google account is offered Accept edits, Ask everything and Plan only; a key class all five", () => {
    expect(antigravityModesFor("google-account", modes).map((m) => m.id)).toEqual(["ask", "askAll", "plan"]);
    expect(antigravityModesFor("api-key", modes).map((m) => m.id)).toEqual(["ask", "askAll", "plan", "auto", "yolo"]);
    expect(antigravityModesFor(null, modes)).toBe(modes);
  });

  test("models: Gemini only on a Google account, everything on a key class", () => {
    const rows = [{ id: "claude-opus-5-5" }, { id: "gemini-4-neon" }];
    expect(antigravityModelsFor("google-account", rows).map((r) => r.id)).toEqual(["gemini-4-neon"]);
    expect(antigravityModelsFor("enterprise", rows)).toBe(rows);
    expect(antigravityModelsFor(null, rows)).toBe(rows);
  });

  test("start mode and Code/Plan per class", () => {
    expect(antigravityStartMode("google-account", "x")).toBe("ask");
    expect(antigravityStartMode("api-key", "x")).toBe("yolo");
    expect(antigravityStartMode(null, "auto")).toBe("auto");
    expect(antigravityCodePlan("google-account", { code: "c", plan: "p" })).toEqual({ code: "ask", plan: "plan" });
    expect(antigravityCodePlan("api-key", { code: "c", plan: "p" })).toEqual({ code: "yolo", plan: "plan" });
    expect(antigravityCodePlan(null, { code: "c", plan: "p" })).toEqual({ code: "c", plan: "p" });
  });

  test("a stored blocked pick yields the fix-it line; allowed picks and key classes yield none", () => {
    expect(antigravityPickFixLine("google-account", { mode: "auto", model: null })).toMatch(/Accept edits/);
    expect(antigravityPickFixLine("google-account", { mode: null, model: "claude-opus-5-5" })).toMatch(/Gemini/);
    expect(antigravityPickFixLine("google-account", { mode: "ask", model: "gemini-4-neon" })).toBeNull();
    expect(antigravityPickFixLine("api-key", { mode: "yolo", model: "claude-opus-5-5" })).toBeNull();
    expect(antigravityPickFixLine(null, { mode: "auto", model: "x" })).toBeNull();
  });

  test("only a Google-account harness blocks a pipeline", () => {
    expect(antigravityBlocksPipeline(builtin)).toBe(true);
    expect(antigravityBlocksPipeline(keyed)).toBe(false);
    expect(antigravityBlocksPipeline({ kind: "claude-code", home: null, env: {} })).toBe(false);
  });
});

describe("pipeline selection", () => {
  const harnesses = [
    { id: "antigravity", kind: "antigravity", home: null, env: {} },
    { id: "agy-key", kind: "antigravity", home: "/h", env: { GEMINI_API_KEY: "k" } },
    { id: "claude-code", kind: "claude-code", home: null, env: {} },
  ] as never;
  const profile = (id: string, harness: string) => ({ id, harness, name: id }) as never;
  const profiles = [profile("g", "antigravity"), profile("k", "agy-key"), profile("c", "claude-code")];

  test("a Google-account Antigravity profile is left out; chosen ones stay so they can be warned about", () => {
    expect(pipelineSelectableProfiles(profiles, harnesses, [null]).map((p) => p.id)).toEqual(["k", "c"]);
    expect(pipelineSelectableProfiles(profiles, harnesses, ["g"]).map((p) => p.id)).toEqual(["g", "k", "c"]);
  });
  test("profileBlocksPipeline", () => {
    expect(profileBlocksPipeline(profiles[0], harnesses)).toBe(true);
    expect(profileBlocksPipeline(profiles[1], harnesses)).toBe(false);
    expect(profileBlocksPipeline(null, harnesses)).toBe(false);
    expect(profileBlocksPipeline(profile("x", "missing"), harnesses)).toBe(false);
  });
});
