/**
 * Does a built dictation helper hold the inference-failure test seam? (docs/plans/agetor-whisper-review-4.md R4-S4)
 *
 * `native/dictation/main.cpp` compiles the seam (`AGETOR_DICTATION_FAIL_INFERENCE`) only into a development build; a release build
 * (`AGETOR_RELEASE_BUILD=1`, which `bun run build` sets) leaves it out, and `scripts/verify-release.ts` checks that it is gone. A
 * test that injects a failure through it can't run against a release helper, which is what `vendor/dictation` holds after a build.
 * The real-binary tests ask here first and skip, with the reason printed, instead of failing on a binary that is correct.
 *
 * Test support only: nothing in the app imports this.
 */
import { readFileSync } from "node:fs";

/** The name the helper reads from its environment. Its presence in the binary is the only thing that says the seam is built in. */
export const HELPER_TEST_SEAM_NAME = "AGETOR_DICTATION_FAIL_INFERENCE";

/** True when the file at `bin` contains `name`. An unreadable file has no seam. */
export function helperHasTestSeam(bin: string, name: string = HELPER_TEST_SEAM_NAME): boolean {
  try {
    return readFileSync(bin).includes(name);
  } catch {
    return false;
  }
}
