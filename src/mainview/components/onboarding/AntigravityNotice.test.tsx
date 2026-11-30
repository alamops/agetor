import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AntigravityNotice } from "./AntigravityNotice.tsx";
import { shouldShowAntigravityNotice } from "@/lib/antigravity-ui";

describe("AntigravityNotice", () => {
  test("says what changed, names the API-key route and links the FAQ", () => {
    const html = renderToStaticMarkup(<AntigravityNotice onDismiss={() => {}} />);
    expect(html).toContain("antigravity-acp-notice");
    expect(html).toContain("Agent Client Protocol");
    expect(html).toContain("Accept");
    expect(html).toContain("Gemini API key");
    expect(html).toContain("antigravity.google/docs/faq");
    expect(html).toContain("antigravity-acp-notice-dismiss");
  });

  test("shows only while pending and an Antigravity harness is on", () => {
    const on = [{ kind: "antigravity" as const, enabled: true }];
    const off = [{ kind: "antigravity" as const, enabled: false }];
    expect(shouldShowAntigravityNotice("pending", on)).toBe(true);
    expect(shouldShowAntigravityNotice("pending", off)).toBe(false);
    expect(shouldShowAntigravityNotice("pending", [{ kind: "codex", enabled: true }])).toBe(false);
    expect(shouldShowAntigravityNotice("dismissed", on)).toBe(false);
    expect(shouldShowAntigravityNotice(undefined, on)).toBe(false);
  });
});

describe("onboarding", () => {
  test("tells the user `agy acp --login` (not the retired `agy login`) and states the limits with the FAQ link", async () => {
    const { LOGIN_COMMAND, AntigravityLimitsLine } = await import("./OnboardingChecklist.tsx");
    expect(LOGIN_COMMAND.antigravity).toBe("agy acp --login");
    const html = renderToStaticMarkup(<AntigravityLimitsLine />);
    expect(html).toContain("you type every prompt");
    expect(html).toContain("antigravity.google/docs/faq");
  });
});
