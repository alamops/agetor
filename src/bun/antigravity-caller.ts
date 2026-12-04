/**
 * What a caller may see of a harness that holds secrets
 * (docs/architecture/security.md, docs/architecture/harness-antigravity.md).
 * The CLI token is the one an agent can read, so:
 *
 * - {@link harnessForCaller}: the app sees a harness's env; the CLI caller sees
 *   every env VALUE redacted (the keys stay), so an API key can't be read back
 *   through the CLI token. Antigravity rows also carry the response-only,
 *   server-derived `antigravitySignIn`.
 * - {@link envHasRedactedValue}: a write that echoes the placeholder back is
 *   refused, so a client can't overwrite a real value with it.
 * - {@link antigravityEnvHoldsKey}: an Antigravity harness holding a key never
 *   hands its shell env to the CLI caller.
 */
import { antigravitySignInClass } from "../shared/antigravity-gate.ts";
import type { Harness } from "../shared/types.ts";
import type { ApiCaller } from "./route-policy.ts";

/** What a CLI caller sees in place of an env value. A PATCH carrying it is refused. */
export const REDACTED_ENV_VALUE = "••••";

type HarnessLike = Pick<Harness, "kind" | "home" | "env">;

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
