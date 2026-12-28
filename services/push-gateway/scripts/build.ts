/**
 * Bundles the gateway into one module, `dist/push-gateway.js`: what the tests run and what the deploy uploads. It needs no install in
 * this folder, only the repository's own (`bun install` at the root, for @noble).
 */
import { join } from "node:path";

const root = join(import.meta.dir, "..");

export async function buildGateway(): Promise<string> {
  const { outputs } = await Bun.build({ entrypoints: [join(root, "src/worker.ts")], target: "browser", format: "esm" });
  return outputs[0]!.text();
}

if (import.meta.main) {
  const out = join(root, "dist/push-gateway.js");
  console.log(`${out}: ${await Bun.write(out, await buildGateway())} bytes`);
}
