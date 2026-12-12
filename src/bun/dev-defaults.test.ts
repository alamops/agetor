import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import pkg from "../../package.json" with { type: "json" };
import { DEV_API_PORT } from "./dev-defaults.ts";

// Why this exists:
//   `bun run dev` / `dev:hmr` must keep dev and packaged-app state separate and
//   listen on DEV_API_PORT. The launcher is cross-platform (`scripts/dev.ts`),
//   so the old "parse the inline env prefix out of package.json" check no longer
//   applies; instead pin that the scripts call the launcher and that the
//   launcher takes the port from the single source of truth. Without this,
//   someone changing dev-defaults.ts (or inlining a new literal) would silently
//   drift and the next dev launch could collide with prod on 4317.

test("package.json dev scripts use the cross-platform launcher", () => {
  expect(pkg.scripts.dev).toBe("bun scripts/dev.ts");
  expect(pkg.scripts["dev:hmr"]).toBe("bun scripts/dev.ts --hmr");
});

test("scripts/dev.ts defaults AGETOR_API_PORT from DEV_API_PORT", () => {
  const source = readFileSync(path.join(import.meta.dir, "../../scripts/dev.ts"), "utf8");
  expect(source).toContain('from "../src/bun/dev-defaults.ts"');
  expect(source).toContain("String(DEV_API_PORT)");
  expect(source).not.toMatch(/AGETOR_API_PORT\s*\?\?=\s*"\d+"/);
});

test("DEV_API_PORT differs from the packaged-app default (4317)", () => {
  // The whole point of the split — if these ever line up, dev and prod
  // can collide on the same port and we're back to the original CORS bug.
  expect(DEV_API_PORT).not.toBe(4317);
});
