/**
 * Bundles the relay into one module, `dist/relay.js`: what the tests run and what the deploy uploads. It needs no install in this
 * folder, only the repository's own (`bun install` at the root, for @noble/hashes).
 */
import { join } from "node:path";

const root = join(import.meta.dir, "..");

export async function buildRelay(entry = join(root, "src/cloudflare/worker.ts")): Promise<string> {
  const { outputs } = await Bun.build({
    entrypoints: [entry],
    target: "browser",
    format: "esm",
    external: ["cloudflare:*"],
  });
  return outputs[0]!.text();
}

if (import.meta.main) {
  const out = join(root, "dist/relay.js");
  console.log(`${out}: ${await Bun.write(out, await buildRelay())} bytes`);
}
