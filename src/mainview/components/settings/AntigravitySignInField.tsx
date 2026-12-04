import { useId } from "react";
import { Input } from "@/components/ui/input";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { ExternalLink } from "@/components/kanban/md-components";
import {
  ANTIGRAVITY_TERMS_URL,
  antigravitySignInClass,
  type AntigravitySignInClass,
} from "../../../shared/antigravity-gate.ts";

/**
 * The sign-in picker of an Antigravity harness (docs/architecture/harness-antigravity.md).
 * The class is config, not a login the agent holds: it chooses how `agy` is
 * authenticated, and only an account with its own home can carry a Gemini API
 * key or Gemini Enterprise (the built-in row shares the user's own login).
 */

/** The link to Google's terms, wherever Antigravity is introduced or managed. */
export function AntigravityTermsLink() {
  return (
    <ExternalLink href={ANTIGRAVITY_TERMS_URL} data-testid="antigravity-terms-link">
      Antigravity terms
    </ExternalLink>
  );
}

const SIGN_IN_DESCRIPTION: Record<AntigravitySignInClass, string> = {
  "google-account": "Uses the Google login agy holds for this account.",
  "api-key": "Signs in with your Gemini API key.",
  enterprise: "Signs in with Gemini Enterprise (Application Default Credentials).",
};

export const SIGN_IN_ITEMS: Array<{ value: AntigravitySignInClass; label: string }> = [
  { value: "google-account", label: "Google account" },
  { value: "api-key", label: "Gemini API key" },
  { value: "enterprise", label: "Gemini Enterprise" },
];

/** The choice the env currently selects, for an account that has its own home.
 *  A `GEMINI_API_KEY` marker that is still blank is the API-key choice (so the
 *  key field appears to be typed into), although the account's class stays
 *  Google until a key is there. */
export function signInChoiceOf(env: Record<string, string>): AntigravitySignInClass {
  const cls = antigravitySignInClass({ kind: "antigravity", home: "/own-home", env });
  return cls === "google-account" && env.GEMINI_API_KEY !== undefined ? "api-key" : cls;
}

/** `env` with the sign-in applied: exactly one of the two markers, or neither. */
export function applySignIn(
  env: Record<string, string>,
  choice: AntigravitySignInClass,
  apiKey: string,
): Record<string, string> {
  const next = { ...env };
  delete next.GEMINI_API_KEY;
  delete next.AGY_ADC_AUTH;
  if (choice === "api-key") next.GEMINI_API_KEY = apiKey;
  if (choice === "enterprise") next.AGY_ADC_AUTH = "true";
  return next;
}

export function AntigravitySignInField({
  hasHome,
  env,
  onEnvChange,
  disabled,
}: {
  /** Whether the harness has its own home (the built-in row, and a draft with no home, don't). */
  hasHome: boolean;
  env: Record<string, string>;
  onEnvChange: (env: Record<string, string>) => void;
  disabled?: boolean;
}) {
  const keyId = useId();
  if (!hasHome) {
    return (
      <div className="space-y-1" data-testid="antigravity-sign-in-note">
        <p className="text-2xs leading-snug text-muted-foreground">
          Uses your own Google login. Add an account with its own home to use an API key or Gemini Enterprise.{" "}
          <AntigravityTermsLink />
        </p>
      </div>
    );
  }
  const choice = signInChoiceOf(env);
  const apiKey = env.GEMINI_API_KEY ?? "";
  const keyMissing = choice === "api-key" && apiKey.trim() === "";
  return (
    <div className="space-y-2" data-testid="antigravity-sign-in">
      <Field>
        <FieldLabel>How this account signs in</FieldLabel>
        <SegmentedControl
          aria-label="How this account signs in"
          testId="antigravity-sign-in-choice"
          value={choice}
          disabled={disabled}
          items={SIGN_IN_ITEMS.map((i) => ({ value: i.value, label: i.label, testId: `antigravity-sign-in-${i.value}` }))}
          onChange={(v) => onEnvChange(applySignIn(env, v as AntigravitySignInClass, v === "api-key" ? apiKey : ""))}
        />
        <FieldDescription>
          {keyMissing ? "Enter a key: without one this account signs in with the Google login." : SIGN_IN_DESCRIPTION[choice]}{" "}
          <AntigravityTermsLink />
        </FieldDescription>
      </Field>
      {choice === "api-key" && (
        <Field controlId={keyId}>
          <FieldLabel>Gemini API key</FieldLabel>
          <Input
            id={keyId}
            type="password"
            autoComplete="off"
            spellCheck={false}
            disabled={disabled}
            value={apiKey}
            onChange={(e) => onEnvChange(applySignIn(env, "api-key", e.target.value))}
            placeholder="AIza…"
            data-testid="antigravity-api-key"
          />
        </Field>
      )}
    </div>
  );
}
