// R4-S4: the real-binary tests that inject a failure skip on a helper without the seam instead of failing on it.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { HELPER_TEST_SEAM_NAME, helperHasTestSeam } from "./seam-probe.ts";

const root = mkdtempSync(path.join(tmpdir(), "agetor-seam-probe-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("helperHasTestSeam", () => {
  test("a binary that holds the name has the seam, one that doesn't has none, and a missing file has none", () => {
    const dev = path.join(root, "dev");
    const release = path.join(root, "release");
    writeFileSync(dev, Buffer.concat([Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 1, 2]), Buffer.from(`\0${HELPER_TEST_SEAM_NAME}\0`), Buffer.from([3, 4])]));
    writeFileSync(release, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 1, 2, 3, 4]));
    expect(helperHasTestSeam(dev)).toBe(true);
    expect(helperHasTestSeam(release)).toBe(false);
    expect(helperHasTestSeam(path.join(root, "absent"))).toBe(false);
  });

  test("a name that is only a prefix of the seam's is not the seam", () => {
    const f = path.join(root, "prefix");
    writeFileSync(f, `x${HELPER_TEST_SEAM_NAME.slice(0, -3)}x`);
    expect(helperHasTestSeam(f)).toBe(false);
  });
});
