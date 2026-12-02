/**
 * An Antigravity harness's sign-in class as the webview sees it, and the mode
 * defaults that follow from it (docs/architecture/harness-antigravity.md).
 * Every class is offered the same modes and models; only the default differs.
 * The class is derived from the harness config exactly as the server derives it
 * (`antigravitySignInClass`). Pure helpers, shared by the launch surfaces and
 * the task settings.
 */
import {
  antigravityCodePlanModes,
  antigravityDefaultMode,
  antigravitySignInClass,
  type AntigravitySignInClass,
} from "../../shared/antigravity-gate.ts";
import type { Harness } from "../../shared/types.ts";

type HarnessLike = Pick<Harness, "kind" | "home" | "env"> & { antigravitySignIn?: Harness["antigravitySignIn"] };

/** The sign-in class of an Antigravity harness, or null for any other kind (or no harness). */
export function antigravityClassOf(harness: HarnessLike | null | undefined): AntigravitySignInClass | null {
  if (!harness || harness.kind !== "antigravity") return null;
  // The app caller sees the full env, so derive it; fall back to the server's
  // own derived field when the env was withheld.
  const derived = antigravitySignInClass(harness);
  return derived === "google-account" && harness.antigravitySignIn ? harness.antigravitySignIn : derived;
}

/** The mode a fresh task on this class starts in; `fallback` for any other kind. */
export function antigravityStartMode(cls: AntigravitySignInClass | null, fallback: string): string {
  return cls ? antigravityDefaultMode(cls) : fallback;
}

/** The Code / Plan toggle targets for this class. */
export function antigravityCodePlan(cls: AntigravitySignInClass | null, fallback: { code: string; plan: string }): { code: string; plan: string } {
  return cls ? antigravityCodePlanModes(cls) : fallback;
}
