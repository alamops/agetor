/**
 * What the CLI and TUI say about Antigravity on a Google account
 * (docs/architecture/harness-antigravity.md). Google's guidance allows only a
 * person to drive that account, so the CLI token can't start, continue or
 * answer it: the core answers 403 `antigravity-person-only`, and these surfaces
 * say so up front instead of failing later. Never a place that sends a turn.
 */
import type { Harness } from "../shared/types.ts";

export const ANTIGRAVITY_READ_ONLY_LINE =
  "Antigravity on a Google account can only be run from the Agetor app — this task is read-only here";

export const ANTIGRAVITY_ADD_REFUSAL =
  "Antigravity on a Google account can only be run from the Agetor app (Google's guidance allows only a person to drive it). "
  + "Use the app, or pick an Antigravity account with a Gemini API key or Gemini Enterprise.";

/** True when the core's `antigravitySignIn` marks this harness a Google account. */
export function isGoogleAccountAntigravity(h: Pick<Harness, "kind" | "antigravitySignIn"> | null | undefined): boolean {
  // A core older than this change sends no class; read it as a Google account (the restrictive one).
  return !!h && h.kind === "antigravity" && (h.antigravitySignIn ?? "google-account") === "google-account";
}

/** The refusal, as a status line, for the 403 an older client path still hits. */
export function isPersonOnlyError(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { code?: unknown }).code === "antigravity-person-only";
}

/** One answer per harness id for `ttlMs`: whether its tasks are read-only here. Fails open. */
export function createAntigravityGuard(
  client: { getHarness?: (id: string) => Promise<Harness> },
  ttlMs = 60_000,
  now: () => number = Date.now,
): { readOnly: (agentId: string) => Promise<boolean> } {
  const cache = new Map<string, { at: number; value: boolean }>();
  const inflight = new Map<string, Promise<boolean>>();
  return {
    readOnly(agentId: string): Promise<boolean> {
      const hit = cache.get(agentId);
      if (hit && now() - hit.at < ttlMs) return Promise.resolve(hit.value);
      const pending = inflight.get(agentId);
      if (pending) return pending;
      if (typeof client.getHarness !== "function") return Promise.resolve(false);
      const p = client
        .getHarness(agentId)
        .then((h) => isGoogleAccountAntigravity(h))
        // A read that fails must not lock a person out of a task the core would allow.
        .catch(() => false)
        .then((value) => {
          cache.set(agentId, { at: now(), value });
          inflight.delete(agentId);
          return value;
        });
      inflight.set(agentId, p);
      return p;
    },
  };
}
