/**
 * Antigravity sign-in class and mode helpers
 * (docs/architecture/harness-antigravity.md).
 *
 * Every sign-in class may use every mode and model, and every caller may drive
 * it. The class still decides how the account signs in and which mode a task
 * with no stored mode runs in. What always holds: Antigravity is reached only
 * through the unmodified `agy` binary, never with one of its internal flags.
 *
 * `src/shared/` stays free of runtime imports from either process: this file
 * imports types only.
 */
import type { Harness } from "./types.ts";

/** Which sign-in a harness runs under. Derived from config only (never from a
 *  settings file or a login the agent holds). */
export type AntigravitySignInClass = "google-account" | "api-key" | "enterprise";

/** Antigravity's terms of service, linked wherever the app introduces it. */
export const ANTIGRAVITY_TERMS_URL = "https://antigravity.google/terms/";

/** How to sign `agy` in once. The ACP server has no in-band login. */
export const ANTIGRAVITY_SIGN_IN_HINT = "Sign in once with `agy acp --login` in a terminal.";

/** `agy` flags that are Google-internal. Agetor never passes one, whatever the
 *  user puts in a harness's env or args. */
export const AGY_INTERNAL_FLAGS: readonly string[] = [
  "--override_user_agent_name",
  "--cloud_code_endpoint",
  "--use_stubby_auth",
  "--is_google3_workspace",
  "--worker",
];

/** The config-derived sign-in class of a harness.
 *
 *  - `enterprise`: its own `home` and `AGY_ADC_AUTH=true` (Application Default
 *    Credentials, the `agent-platform` auth method).
 *  - `api-key`: its own `home` and a non-blank `GEMINI_API_KEY`.
 *  - anything else is `google-account`, including the built-in row (`home:
 *    null`) whatever its env holds: the built-in row shares the user's own
 *    `agy` login.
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

/** The mode a Google-account harness runs when none is stored: agy's own
 *  `auto`, which approves edits and safe commands and asks before irreversible
 *  actions. `AGENT_OPTIONS.antigravity.modes[0]` is this mode. */
export const ANTIGRAVITY_GOOGLE_DEFAULT_MODE: "auto" | "yolo" = "auto";

/** The mode a task with no stored mode runs in. An API-key or Enterprise
 *  harness keeps the hands-off default so a pipeline doesn't stall on a card. */
export function antigravityDefaultMode(cls: AntigravitySignInClass): "auto" | "yolo" {
  return cls === "google-account" ? ANTIGRAVITY_GOOGLE_DEFAULT_MODE : "yolo";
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
