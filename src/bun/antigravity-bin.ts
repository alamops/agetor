/**
 * The command name `agy` is resolved from when neither a harness `bin` nor
 * `AGETOR_ANTIGRAVITY_BIN` says otherwise.
 *
 * `agy` on a developer's PATH is usually signed in to a personal Google
 * account, and agetor must never send it unattended traffic. Under
 * `NODE_ENV=test` the PATH fallback therefore fails closed: a test file that
 * deletes the variable `src/test-preload.ts` pins (and forgets to restore it)
 * resolves to a path that cannot exist, not to the real CLI
 * (`src/bun/test-preload-pins.test.ts`).
 */
export const ANTIGRAVITY_TEST_BIN = "/nonexistent/agetor-test-agy";

export function antigravityFallbackBin(): string {
  return process.env.NODE_ENV === "test" ? ANTIGRAVITY_TEST_BIN : "agy";
}
