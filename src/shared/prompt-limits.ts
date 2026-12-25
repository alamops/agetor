// Shared by both processes — must stay free of runtime imports from either
// side (see refs.ts's header for the same rule). `src/bun/agents.ts` is the
// spawn-time enforcer (it throws above this budget when building the gemini
// launch); this module is what lets the webview/CLI pre-check the same
// budget before ever calling createTask/startTask, so an over-cap prompt can
// be caught with a clear message instead of surfacing as a failed run.
import type { AgentKind } from "./types.ts";

/** Gemini reads its prompt from stdin and cuts it here (`MAX_STDIN_SIZE` in its bundle), so a longer one is refused first. */
export const GEMINI_PROMPT_MAX_BYTES = 8 * 1024 * 1024;

/** The longest prompt of a kind, in bytes. A kind absent from this map has no limit. */
export const PROMPT_MAX_BYTES: Partial<Record<AgentKind, number>> = {
  gemini: GEMINI_PROMPT_MAX_BYTES,
};

/**
 * Whether `prompt` exceeds `kind`'s limit, and by how much.
 * Returns null when the kind is uncapped or the prompt fits — the common
 * case, so callers can do `const overage = promptByteOverage(kind, prompt);
 * if (overage) { ... }` without an extra boolean. Byte length is measured
 * with `TextEncoder`, matching `Buffer.byteLength(prompt, "utf8")` on the
 * spawn side.
 */
export function promptByteOverage(kind: AgentKind, prompt: string): { limit: number; bytes: number } | null {
  const limit = PROMPT_MAX_BYTES[kind];
  if (limit == null) return null;
  const bytes = new TextEncoder().encode(prompt).length;
  return bytes > limit ? { limit, bytes } : null;
}
