/**
 * Antigravity compliance gate (docs/architecture/harness-antigravity.md).
 *
 * On a personal Google login, Antigravity may only be driven the way Google's
 * guidance allows: an interactive client where a person types every prompt and
 * answers every permission, with Gemini models only. An API key or Gemini
 * Enterprise lifts those limits. Every decision lives here, as one pure
 * function, so every boundary (HTTP routes, the orchestrator, the pipeline
 * runner, the pickers, the driver) answers the same way.
 *
 * `src/shared/` stays free of runtime imports from either process: this file
 * imports types only.
 */
import type { Harness } from "./types.ts";

/** Which sign-in a harness runs under. Derived from config only (never from a
 *  settings file or a login the agent holds). */
export type AntigravitySignInClass = "google-account" | "api-key" | "enterprise";

/** Who caused a turn to start. Only `person` may start one on a Google account. */
export type AntigravitySource = "person" | "cli" | "pipeline" | "continuation" | "recovery";

export type AntigravityGateCode =
  | "antigravity-person-only"
  | "antigravity-no-auto"
  | "antigravity-gemini-only";

export type AntigravityGateResult =
  | { ok: true }
  | { ok: false; code: AntigravityGateCode; error: string; fix: string };

/** Antigravity's own FAQ, linked from every statement of the limits. */
export const ANTIGRAVITY_FAQ_URL = "https://antigravity.google/docs/faq";

/** How to sign `agy` in once. The ACP server has no in-band login. */
export const ANTIGRAVITY_SIGN_IN_HINT = "Sign in once with `agy acp --login` in a terminal.";

/** The one-line statement of the limits (R6): harness row, onboarding, README. */
export const ANTIGRAVITY_LIMITS_LINE =
  "On a Google account, Antigravity runs only from a person: you type every prompt and approve every permission, with Gemini models only. Pipelines, the CLI and Full access need a Gemini API key or Gemini Enterprise.";

/** `agy` flags that are Google-internal. Agetor never passes one, whatever the
 *  user puts in a harness's env or args. */
export const AGY_INTERNAL_FLAGS: readonly string[] = [
  "--override_user_agent_name",
  "--cloud_code_endpoint",
  "--use_stubby_auth",
  "--is_google3_workspace",
  "--worker",
];

/** Modes a Google-account harness may use: every one asks a person. */
const GOOGLE_MODES = ["ask", "askAll", "plan"] as const;
/** Modes an API-key or Enterprise harness may use: all of them. */
const KEY_MODES = ["ask", "askAll", "plan", "auto", "yolo"] as const;

/** The config-derived sign-in class of a harness.
 *
 *  - `enterprise`: its own `home` and `AGY_ADC_AUTH=true` (Application Default
 *    Credentials, the `agent-platform` auth method).
 *  - `api-key`: its own `home` and a non-blank `GEMINI_API_KEY`.
 *  - anything else is `google-account`, including the built-in row (`home:
 *    null`) whatever its env holds: the built-in row shares the user's own
 *    login, so a key in its env can't lift the limits.
 */
export function antigravitySignInClass(h: Pick<Harness, "kind" | "home" | "env">): AntigravitySignInClass {
  if (h.kind !== "antigravity") return "google-account";
  const home = typeof h.home === "string" ? h.home.trim() : "";
  if (!home) return "google-account";
  const env = h.env ?? {};
  if (env.AGY_ADC_AUTH === "true") return "enterprise";
  const key = env.GEMINI_API_KEY;
  if (typeof key === "string" && key.trim() !== "") return "api-key";
  return "google-account";
}

/** A Gemini model id (`gemini-…`), the only family allowed on a Google account. */
export function isGeminiModelId(id: string | null | undefined): boolean {
  return typeof id === "string" && /^gemini-/.test(id);
}

/** The mode ids a harness of this class may use, in picker order. */
export function antigravityAllowedModes(cls: AntigravitySignInClass): readonly string[] {
  return cls === "google-account" ? GOOGLE_MODES : KEY_MODES;
}

/** The mode a task with no stored mode runs in. Google asks per edit
 *  (`accept-edits`); an API key keeps the hands-off default so a pipeline
 *  doesn't stall on a card. */
export function antigravityDefaultMode(cls: AntigravitySignInClass): "ask" | "yolo" {
  return cls === "google-account" ? "ask" : "yolo";
}

/** Code/Plan toggle targets for a class. */
export function antigravityCodePlanModes(cls: AntigravitySignInClass): { code: string; plan: string } {
  return { code: antigravityDefaultMode(cls), plan: "plan" };
}

/** Agetor mode → the `agy acp` mode id sent with `session/set_mode`. `yolo`
 *  has no ACP mode: it is the `--dangerously-skip-permissions` flag. */
export function antigravityAcpModeId(mode: string): "default" | "accept-edits" | "plan" | "auto" | null {
  switch (mode) {
    case "askAll":
      return "default";
    case "ask":
      return "accept-edits";
    case "plan":
      return "plan";
    case "auto":
      return "auto";
    default:
      return null;
  }
}

/** Keep only the rows a class may pick, in the input order. */
export function filterAntigravityModels<T extends { id: string }>(cls: AntigravitySignInClass, rows: T[]): T[] {
  if (cls !== "google-account") return rows;
  return rows.filter((r) => isGeminiModelId(r.id));
}

/**
 * The single decision. Checks run in this order and the first failure wins:
 * source (person-only), mode (no auto-approval), model (Gemini only).
 *
 * `mode` / `model` are the values the turn would run with. A null means "the
 * class default", which is always allowed.
 */
export function antigravityGate(
  cls: AntigravitySignInClass,
  i: { source: AntigravitySource; mode: string | null; model: string | null },
): AntigravityGateResult {
  if (cls !== "google-account") return { ok: true };
  if (i.source !== "person") {
    return {
      ok: false,
      code: "antigravity-person-only",
      error:
        "Antigravity on a Google account can only run from a person in the Agetor app: a pipeline, the CLI or an agent can't start or continue its turns.",
      fix: "Run it from the Agetor app, or add an Antigravity account with a Gemini API key or Gemini Enterprise in Settings → Harnesses.",
    };
  }
  if (i.mode != null && !(GOOGLE_MODES as readonly string[]).includes(i.mode)) {
    return {
      ok: false,
      code: "antigravity-no-auto",
      error: `Antigravity on a Google account can't run in "${i.mode}": every permission has to be answered by a person.`,
      fix: "Pick Accept edits, Ask everything or Plan. Auto and Full access need a Gemini API key or Gemini Enterprise.",
    };
  }
  if (i.model != null && !isGeminiModelId(i.model)) {
    return {
      ok: false,
      code: "antigravity-gemini-only",
      error: `Antigravity on a Google account runs Gemini models only ("${i.model}" is not one).`,
      fix: "Pick a Gemini model, or add an Antigravity account with a Gemini API key or Gemini Enterprise.",
    };
  }
  return { ok: true };
}

/** HTTP status for a gate code: the person-only refusal is a 403, the value
 *  refusals are 400s. */
export function antigravityGateStatus(code: AntigravityGateCode): 400 | 403 {
  return code === "antigravity-person-only" ? 403 : 400;
}
