import { useId } from "react";
import { Input } from "@/components/ui/input";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { SegmentedControl } from "@/components/ui/segmented-control";
import {
  ANTIGRAVITY_FAQ_URL,
  ANTIGRAVITY_LIMITS_LINE,
  antigravitySignInClass,
  type AntigravitySignInClass,
} from "../../../shared/antigravity-gate.ts";

/**
 * The sign-in picker of an Antigravity harness (docs/architecture/harness-antigravity.md).
 * The class is config, not a login the agent holds: a Gemini API key or Gemini
 * Enterprise lifts the Google-account limits, and only an account with its own
 * home can carry one (the built-in row shares the user's own login).
 */

export const SIGN_IN_ITEMS: Array<{ value: AntigravitySignInClass; label: string }> = [
  { value: "google-account", label: "Google account" },
  { value: "api-key", label: "Gemini API key" },
  { value: "enterprise", label: "Gemini Enterprise" },
];

/** The class the env currently selects, for an account that has its own home. */
export function signInChoiceOf(env: Record<string, string>): AntigravitySignInClass {
  return antigravitySignInClass({ kind: "antigravity", home: "/own-home", env });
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
        <p className="text-[11px] leading-snug text-muted-foreground">
          Add an account with its own home to use an API key or Gemini Enterprise. {ANTIGRAVITY_LIMITS_LINE}{" "}
          <a className="underline" href={ANTIGRAVITY_FAQ_URL} target="_blank" rel="noreferrer">FAQ</a>
        </p>
      </div>
    );
  }
  const choice = signInChoiceOf(env);
  const apiKey = env.GEMINI_API_KEY ?? "";
  return (
    <div className="space-y-2" data-testid="antigravity-sign-in">
      <Field>
        <FieldLabel>Sign-in</FieldLabel>
        <SegmentedControl
          aria-label="Antigravity sign-in"
          testId="antigravity-sign-in-choice"
          value={choice}
          disabled={disabled}
          items={SIGN_IN_ITEMS.map((i) => ({ value: i.value, label: i.label, testId: `antigravity-sign-in-${i.value}` }))}
          onChange={(v) => onEnvChange(applySignIn(env, v as AntigravitySignInClass, v === "api-key" ? apiKey : ""))}
        />
        <FieldDescription>
          {choice === "google-account"
            ? ANTIGRAVITY_LIMITS_LINE
            : choice === "api-key"
              ? "Runs on your Gemini API key: Auto and Full access are available, and pipelines and the CLI can start turns."
              : "Runs on Gemini Enterprise (Application Default Credentials): Auto and Full access are available, and pipelines and the CLI can start turns."}{" "}
          <a className="underline" href={ANTIGRAVITY_FAQ_URL} target="_blank" rel="noreferrer">FAQ</a>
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
            aria-describedby={`${keyId}-description`}
          />
        </Field>
      )}
    </div>
  );
}
