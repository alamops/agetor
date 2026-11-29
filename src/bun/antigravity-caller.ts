/**
 * The caller-dependent half of the Antigravity compliance rules
 * (docs/architecture/harness-antigravity.md, docs/architecture/security.md).
 * The pure decisions live in `src/shared/antigravity-gate.ts`; this module is
 * the HTTP boundary's two helpers:
 *
 * - {@link personOnlyRefusal}: the CLI token, which an agent can read, never
 *   creates, starts, sends to or answers an Antigravity task on a
 *   Google-account harness. The route handlers call it before the work.
 * - {@link harnessForCaller}: a harness as one caller may see it. The app sees
 *   its env; the CLI caller sees every env VALUE redacted (the keys stay), so
 *   an API key can't be read back through the CLI token. Antigravity rows also
 *   carry the response-only, server-derived `antigravitySignIn`.
 */
import { antigravitySignInClass } from "../shared/antigravity-gate.ts";
import type { Harness } from "../shared/types.ts";
import type { ApiCaller } from "./route-policy.ts";

/** What a CLI caller sees in place of an env value. A PATCH carrying it is refused. */
export const REDACTED_ENV_VALUE = "••••";

export const PERSON_ONLY_CODE = "antigravity-person-only";

export const PERSON_ONLY_MESSAGE =
  "Antigravity on a Google account can only be driven by a person in the Agetor app: the CLI can't create, start, send to or answer it. Use the app, or add an Antigravity account with a Gemini API key or Gemini Enterprise.";

type HarnessLike = Pick<Harness, "kind" | "home" | "env">;

/** True when this harness is an Antigravity one on a Google account. */
export function isGoogleAccountAntigravity(harness: HarnessLike | null | undefined): boolean {
  return !!harness && harness.kind === "antigravity" && antigravitySignInClass(harness) === "google-account";
}

/**
 * `{ status: 403, code, error }` when `caller` may not drive `harness`, else
 * null. Anything that is not the app token (the CLI token, or an unresolved
 * caller) is refused: the app caller is the only person.
 */
export function personOnlyRefusal(
  caller: ApiCaller | null,
  harness: HarnessLike | null | undefined,
): { status: 403; code: typeof PERSON_ONLY_CODE; error: string } | null {
  if (caller === "app") return null;
  if (!isGoogleAccountAntigravity(harness)) return null;
  return { status: 403, code: PERSON_ONLY_CODE, error: PERSON_ONLY_MESSAGE };
}

/** The harness as `caller` may see it (see the module doc). Never mutates `h`. */
export function harnessForCaller(h: Harness, caller: ApiCaller | null): Harness {
  const withClass: Harness = h.kind === "antigravity" ? { ...h, antigravitySignIn: antigravitySignInClass(h) } : h;
  if (caller === "app") return withClass;
  const env: Record<string, string> = {};
  for (const key of Object.keys(withClass.env ?? {})) env[key] = REDACTED_ENV_VALUE;
  return { ...withClass, env };
}

/** True when an env map carries a redacted placeholder (a client that echoed what it read). */
export function envHasRedactedValue(env: unknown): boolean {
  if (!env || typeof env !== "object") return false;
  return Object.values(env as Record<string, unknown>).some((v) => v === REDACTED_ENV_VALUE);
}

/** The env of a harness for the app caller, sensitive keys included. True when
 *  an Antigravity harness holds a key a CLI caller must never be handed. */
export function antigravityEnvHoldsKey(harness: HarnessLike | null | undefined): boolean {
  if (!harness || harness.kind !== "antigravity") return false;
  const env = harness.env ?? {};
  return ["GEMINI_API_KEY", "GOOGLE_API_KEY"].some((k) => typeof env[k] === "string" && env[k]!.trim() !== "");
}
