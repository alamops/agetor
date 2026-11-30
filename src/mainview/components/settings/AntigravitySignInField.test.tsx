import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AntigravitySignInField, applySignIn, signInChoiceOf } from "./AntigravitySignInField.tsx";

describe("applySignIn / signInChoiceOf", () => {
  test("each choice leaves exactly its own marker, keeping unrelated env", () => {
    const base = { FOO: "bar", GEMINI_API_KEY: "old", AGY_ADC_AUTH: "true" };
    expect(applySignIn(base, "google-account", "")).toEqual({ FOO: "bar" });
    expect(applySignIn(base, "api-key", "k1")).toEqual({ FOO: "bar", GEMINI_API_KEY: "k1" });
    expect(applySignIn(base, "enterprise", "")).toEqual({ FOO: "bar", AGY_ADC_AUTH: "true" });
  });
  test("the choice round-trips through the gate's own class rule", () => {
    expect(signInChoiceOf({})).toBe("google-account");
    expect(signInChoiceOf({ GEMINI_API_KEY: "k" })).toBe("api-key");
    expect(signInChoiceOf({ AGY_ADC_AUTH: "true" })).toBe("enterprise");
    expect(signInChoiceOf({ GEMINI_API_KEY: " " })).toBe("google-account");
  });
  test("picking API key before typing one stays a Google account until a key exists", () => {
    expect(signInChoiceOf(applySignIn({}, "api-key", ""))).toBe("google-account");
    expect(signInChoiceOf(applySignIn({}, "api-key", "k"))).toBe("api-key");
  });
});

describe("AntigravitySignInField", () => {
  const noop = () => {};
  test("an account with its own home shows the three-way picker; the key field only for API key", () => {
    const google = renderToStaticMarkup(<AntigravitySignInField hasHome env={{}} onEnvChange={noop} />);
    for (const id of ["google-account", "api-key", "enterprise"]) expect(google).toContain(`antigravity-sign-in-${id}`);
    expect(google).not.toContain("antigravity-api-key");
    const key = renderToStaticMarkup(<AntigravitySignInField hasHome env={{ GEMINI_API_KEY: "k" }} onEnvChange={noop} />);
    expect(key).toContain('data-testid="antigravity-api-key"');
    expect(key).toContain('type="password"');
    const ent = renderToStaticMarkup(<AntigravitySignInField hasHome env={{ AGY_ADC_AUTH: "true" }} onEnvChange={noop} />);
    expect(ent).not.toContain("antigravity-api-key");
  });
  test("the built-in row and a draft with no home are told to add an account with its own home", () => {
    const html = renderToStaticMarkup(<AntigravitySignInField hasHome={false} env={{}} onEnvChange={noop} />);
    expect(html).toContain("Add an account with its own home");
    expect(html).not.toContain("antigravity-sign-in-choice");
    expect(html).toContain("antigravity.google/docs/faq");
  });
});

describe("HarnessAccountRow's Antigravity limits line", () => {
  test("states the sign-in class and the one-line limits with the FAQ link", async () => {
    const { AntigravityLimits } = await import("./HarnessAccountRow.tsx");
    const google = renderToStaticMarkup(
      <AntigravityLimits harness={{ id: "antigravity", kind: "antigravity", label: "Antigravity", isBuiltin: true, home: null, bin: null, env: {}, enabled: true }} />,
    );
    expect(google).toContain("Sign-in: Google account");
    expect(google).toContain("you type every prompt");
    expect(google).toContain("antigravity.google/docs/faq");
    const key = renderToStaticMarkup(
      <AntigravityLimits harness={{ id: "k", kind: "antigravity", label: "K", isBuiltin: false, home: "/h", bin: null, env: { GEMINI_API_KEY: "x" }, enabled: true }} />,
    );
    expect(key).toContain("Sign-in: Gemini API key");
    expect(key).not.toContain("you type every prompt");
  });
});
