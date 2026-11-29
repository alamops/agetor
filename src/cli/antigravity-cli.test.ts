import { describe, expect, test } from "bun:test";
import {
  ANTIGRAVITY_ADD_REFUSAL,
  ANTIGRAVITY_READ_ONLY_LINE,
  createAntigravityGuard,
  isGoogleAccountAntigravity,
  isPersonOnlyError,
} from "./antigravity-cli.ts";
import { ApiError } from "./api-client.ts";

const h = (over: Record<string, unknown>) => ({ id: "x", kind: "antigravity", label: "x", isBuiltin: false, home: null, bin: null, env: {}, enabled: true, ...over }) as never;

describe("antigravity-cli", () => {
  test("a Google account (or a core that sends no class) is read-only; a key class and other kinds are not", () => {
    expect(isGoogleAccountAntigravity(h({ antigravitySignIn: "google-account" }))).toBe(true);
    expect(isGoogleAccountAntigravity(h({}))).toBe(true);
    expect(isGoogleAccountAntigravity(h({ antigravitySignIn: "api-key" }))).toBe(false);
    expect(isGoogleAccountAntigravity(h({ antigravitySignIn: "enterprise" }))).toBe(false);
    expect(isGoogleAccountAntigravity(h({ kind: "codex" }))).toBe(false);
    expect(isGoogleAccountAntigravity(null)).toBe(false);
  });

  test("the core's 403 code is recognised", () => {
    expect(isPersonOnlyError(new ApiError(403, { code: "antigravity-person-only", error: "x" }, "x"))).toBe(true);
    expect(isPersonOnlyError(new ApiError(403, { code: "desktop-only" }, "x"))).toBe(false);
    expect(isPersonOnlyError(new Error("x"))).toBe(false);
  });

  test("the lines say what to do", () => {
    expect(ANTIGRAVITY_READ_ONLY_LINE).toContain("Agetor app");
    expect(ANTIGRAVITY_ADD_REFUSAL).toContain("Gemini API key");
  });

  test("the guard reads one harness once per ttl, single-flight, and fails open", async () => {
    let calls = 0;
    let t = 0;
    const guard = createAntigravityGuard(
      {
        getHarness: async (id: string) => {
          calls++;
          if (id === "boom") throw new Error("down");
          return h({ id, antigravitySignIn: id === "key" ? "api-key" : "google-account" });
        },
      },
      1000,
      () => t,
    );
    const [a, b] = await Promise.all([guard.readOnly("g"), guard.readOnly("g")]);
    expect([a, b]).toEqual([true, true]);
    expect(calls).toBe(1);
    expect(await guard.readOnly("g")).toBe(true);
    expect(calls).toBe(1);
    t = 2000;
    await guard.readOnly("g");
    expect(calls).toBe(2);
    expect(await guard.readOnly("key")).toBe(false);
    expect(await guard.readOnly("boom")).toBe(false);
    // A client without the method (an older core's partial test client) never blocks.
    expect(await createAntigravityGuard({}).readOnly("g")).toBe(false);
  });
});
