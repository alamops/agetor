/**
 * `scripts/test-ci.ts` runs several test files at a time. On macOS two servers
 * can listen on one port, and a request of one file then reaches the other's.
 */
import { expect, test } from "bun:test";
import path from "node:path";

test("no two test files start their API on the same port", async () => {
  const src = path.join(import.meta.dir, "..");
  const files = new Map<string, string[]>();
  for await (const file of new Bun.Glob("**/*.test.{ts,tsx}").scan(src)) {
    const text = await Bun.file(path.join(src, file)).text();
    for (const port of new Set(Array.from(text.matchAll(/AGETOR_API_PORT\s*=\s*"([1-9]\d+)"/g), (m) => m[1]!))) {
      files.set(port, [...(files.get(port) ?? []), file]);
    }
  }
  expect([...files].filter(([, sharing]) => sharing.length > 1)).toEqual([]);
});
