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

/** The host's own environment: the core's, minus the variables of rule 8. A new object. Windows variable names are
 *  case-insensitive (`agetor_api_token` is `AGETOR_API_TOKEN` to the process that reads it), so there they are compared in
 *  upper case; elsewhere names are compared as they are. */
export function scrubHostEnv(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    const name = platform === "win32" ? k.toUpperCase() : k;
    if (SCRUBBED_EXACT.has(name) || SCRUBBED_PREFIXES.some((p) => name.startsWith(p))) continue;
    out[k] = v;
  }
  return out;
}
