import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AntigravitySignInField, applySignIn, signInChoiceOf } from "./AntigravitySignInField.tsx";
// Up here and not in the tests: what they bring along can take longer to load than one test may.
import { OnboardingChecklist } from "../onboarding/OnboardingChecklist.tsx";
import { AntigravitySignInLine } from "./HarnessAccountRow.tsx";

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
  });
  test("picking API key before typing one stays on API key, so there is a field to type into", () => {
    expect(signInChoiceOf(applySignIn({}, "api-key", ""))).toBe("api-key");
    expect(signInChoiceOf({ GEMINI_API_KEY: " " })).toBe("api-key");
    expect(signInChoiceOf(applySignIn({}, "api-key", "k"))).toBe("api-key");
    expect(signInChoiceOf(applySignIn({ GEMINI_API_KEY: "" }, "google-account", ""))).toBe("google-account");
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
  test("a blank key shows the key field and says what happens without one", () => {
    const html = renderToStaticMarkup(<AntigravitySignInField hasHome env={{ GEMINI_API_KEY: "" }} onEnvChange={noop} />);
    expect(html).toContain('data-testid="antigravity-api-key"');
    expect(html).toContain("without one this account signs in with the Google login");
    expect(html).not.toContain("Signs in with your Gemini API key.");
  });
  test("the built-in row and a draft with no home are told to add an account with its own home", () => {
    const html = renderToStaticMarkup(<AntigravitySignInField hasHome={false} env={{}} onEnvChange={noop} />);
    expect(html).toContain("Add an account with its own home");
    expect(html).not.toContain("antigravity-sign-in-choice");
    expect(html).toContain('href="https://antigravity.google/terms/"');
  });
  test("each sign-in choice is described by its authenticate method, with the terms link and no limits text", () => {
    const cases: Array<[Record<string, string>, string]> = [
      [{}, "Uses the Google login agy holds for this account."],
      [{ GEMINI_API_KEY: "k" }, "Signs in with your Gemini API key."],
      [{ AGY_ADC_AUTH: "true" }, "Signs in with Gemini Enterprise"],
    ];
    for (const [env, text] of cases) {
      const html = renderToStaticMarkup(<AntigravitySignInField hasHome env={env} onEnvChange={noop} />);
      expect(html).toContain("How this account signs in");
      expect(html).toContain(text);
      expect(html).toContain('href="https://antigravity.google/terms/"');
      expect(html).toContain("Antigravity terms");
      expect(html).not.toContain("you type every prompt");
      expect(html).not.toContain("pipelines");
    }
  });
});

describe("HarnessAccountRow's Antigravity sign-in line", () => {
  test("states the sign-in class and links the terms, with no limits text", () => {
    const google = renderToStaticMarkup(
      <AntigravitySignInLine harness={{ id: "antigravity", kind: "antigravity", label: "Antigravity", isBuiltin: true, home: null, bin: null, env: {}, enabled: true }} />,
    );
    expect(google).toContain("Sign-in: Google account");
    expect(google).toContain('href="https://antigravity.google/terms/"');
    expect(google).not.toContain("you type every prompt");
    const key = renderToStaticMarkup(
      <AntigravitySignInLine harness={{ id: "k", kind: "antigravity", label: "K", isBuiltin: false, home: "/h", bin: null, env: { GEMINI_API_KEY: "x" }, enabled: true }} />,
    );
    expect(key).toContain("Sign-in: Gemini API key");
    expect(key).toContain("Antigravity terms");
  });
});

describe("OnboardingChecklist's Antigravity row", () => {
  test("an available Antigravity harness links the terms; another harness does not", () => {
    const noopAction = () => {};
    const render = (kind: "antigravity" | "codex") =>
      renderToStaticMarkup(
        <OnboardingChecklist
          steps={[{ id: "harness", done: false }] as never}
          statuses={[{ harnessId: kind, kind, available: true, loggedIn: true }] as never}
          harnessRows={null}
          complete={false}
          crews={[]}
          agentNames={[]}
          compact={false}
          onOpenSettingsHarnesses={noopAction}
          onOpenSettingsAgents={noopAction}
          onNewProject={() => {}}
          onWriteToLead={null}
          onFocusNewTask={noopAction}
          onOpenTerminal={noopAction}
          onCheckHarnesses={noopAction}
          onCreateAgent={noopAction}
          onNewPipeline={noopAction}
          onOpenPipelines={noopAction}
          onOpenGit={noopAction}
          onTakeTour={noopAction}
          onDismiss={noopAction}
        />,
      );
    const agy = render("antigravity");
    expect(agy).toContain('href="https://antigravity.google/terms/"');
    expect(agy).not.toContain("you type every prompt");
    const codex = render("codex");
    expect(codex).toContain("codex");
    expect(codex).not.toContain("antigravity-terms-link");
  });
});
