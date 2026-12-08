/**
 * The host's environment rule (rule 8), in a module of its own so the core-side launcher can use it
 * without importing `main.ts`, whose top-level start would pull the host's whole entry (and its
 * top-level await) into the core's bundle.
 */

/** Environment variables the host does not keep: Agetor's own credentials and the switches that
 *  describe the core that launched it (rule 8). */
const SCRUBBED_EXACT = new Set([
  "AGETOR_API_TOKEN",
  "AGETOR_LAUNCHED_BY",
  "AGETOR_HEADLESS",
  "AGETOR_DAEMON_IDLE_MS",
]);
const SCRUBBED_PREFIXES = ["AGETOR_LOGIN_ITEM_", "AGETOR_LOGIN_DAEMON_"];

/** The host's own environment: the core's, minus the variables of rule 8. A new object. */
export function scrubHostEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    if (SCRUBBED_EXACT.has(k) || SCRUBBED_PREFIXES.some((p) => k.startsWith(p))) continue;
    out[k] = v;
  }
  return out;
}
