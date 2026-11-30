/**
 * What the webview offers for an Antigravity harness depends on its sign-in
 * class (docs/architecture/harness-antigravity.md): a Google account asks a
 * person for every permission and runs Gemini models only; an API key or
 * Gemini Enterprise lifts that. The class is derived from the harness config
 * exactly as the server derives it (`antigravitySignInClass`), so a surface
 * never offers a pick the server will refuse. Pure helpers, shared by the
 * launch surfaces, the task settings and the pipeline editor.
 */
import {
  antigravityAllowedModes,
  antigravityCodePlanModes,
  antigravityDefaultMode,
  antigravityGate,
  antigravitySignInClass,
  filterAntigravityModels,
  type AntigravitySignInClass,
} from "../../shared/antigravity-gate.ts";
import type { AgentProfile, Harness } from "../../shared/types.ts";

type HarnessLike = Pick<Harness, "kind" | "home" | "env"> & { antigravitySignIn?: Harness["antigravitySignIn"] };

/** The sign-in class of an Antigravity harness, or null for any other kind (or no harness). */
export function antigravityClassOf(harness: HarnessLike | null | undefined): AntigravitySignInClass | null {
  if (!harness || harness.kind !== "antigravity") return null;
  // The app caller sees the full env, so derive it; fall back to the server's
  // own derived field when the env was withheld.
  const derived = antigravitySignInClass(harness);
  return derived === "google-account" && harness.antigravitySignIn ? harness.antigravitySignIn : derived;
}

/** Only the modes the class may use; a non-Antigravity list passes through. */
export function antigravityModesFor<T extends { id: string }>(cls: AntigravitySignInClass | null, modes: T[]): T[] {
  if (!cls) return modes;
  const allowed = antigravityAllowedModes(cls);
  return modes.filter((m) => allowed.includes(m.id));
}

/** Only the models the class may use. */
export function antigravityModelsFor<T extends { id: string }>(cls: AntigravitySignInClass | null, models: T[]): T[] {
  return cls ? filterAntigravityModels(cls, models) : models;
}

/** The mode a fresh task on this class starts in. */
export function antigravityStartMode(cls: AntigravitySignInClass | null, fallback: string): string {
  return cls ? antigravityDefaultMode(cls) : fallback;
}

/** The Code / Plan toggle targets for this class. */
export function antigravityCodePlan(cls: AntigravitySignInClass | null, fallback: { code: string; plan: string }): { code: string; plan: string } {
  return cls ? antigravityCodePlanModes(cls) : fallback;
}

/**
 * A fix-it line for a stored mode or model the class can't run (a frozen
 * profile with `auto`, a task left on a Claude model), or null when it can.
 * The person-only rule is about who starts a turn, not about what is picked,
 * so it never appears here.
 */
export function antigravityPickFixLine(
  cls: AntigravitySignInClass | null,
  pick: { mode: string | null; model: string | null },
): string | null {
  if (!cls) return null;
  const r = antigravityGate(cls, { source: "person", mode: pick.mode, model: pick.model });
  return r.ok ? null : r.fix;
}

/** Whether a Google-account agent can't be a pipeline step or subagent. */
export function antigravityBlocksPipeline(harness: HarnessLike | null | undefined): boolean {
  return antigravityClassOf(harness) === "google-account";
}

/** The server preference migration 098 sets (`pending`) on an install that already used Antigravity. */
export const ANTIGRAVITY_NOTICE_PREF = "antigravityAcpNotice";

/** The one-time notice shows only while the preference says `pending` and an
 *  Antigravity harness is enabled; no preference, `dismissed` or anything else shows nothing. */
export function shouldShowAntigravityNotice(
  pref: string | undefined,
  harnesses: ReadonlyArray<Pick<Harness, "kind" | "enabled">>,
): boolean {
  return pref === "pending" && harnesses.some((h) => h.kind === "antigravity" && h.enabled !== false);
}

/** The text shown where a Google-account Antigravity agent can't be used in a pipeline. */
export const PIPELINE_BLOCKED_TEXT = "Can't run in a pipeline on a Google account";

/** Whether a profile's harness is a Google-account Antigravity one. */
export function profileBlocksPipeline(
  profile: Pick<AgentProfile, "harness"> | null | undefined,
  harnesses: ReadonlyArray<Harness>,
): boolean {
  if (!profile) return false;
  return antigravityBlocksPipeline(harnesses.find((h) => h.id === profile.harness));
}

/** The profiles a pipeline step or delegation list may newly pick: blocked ones
 *  are left out, except those already chosen (kept so the editor can warn about
 *  them instead of silently dropping a saved choice). */
export function pipelineSelectableProfiles(
  profiles: ReadonlyArray<AgentProfile>,
  harnesses: ReadonlyArray<Harness>,
  keepIds: ReadonlyArray<string | null>,
): AgentProfile[] {
  const keep = new Set(keepIds.filter((id): id is string => id != null));
  return profiles.filter((p) => keep.has(p.id) || !profileBlocksPipeline(p, harnesses));
}
