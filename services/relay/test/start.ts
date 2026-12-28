/** Runs the built relay in workerd, the runtime Cloudflare uses, on this machine. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RelayLimits } from "../src/mailbox/limits.ts";
import { buildRelay } from "../scripts/build.ts";

export const COMPATIBILITY_DATE = "2026-12-01";

export interface LocalRelay {
  url: string;
  stop(): Promise<void>;
}

export async function startRelay(opts: { limits?: Partial<RelayLimits>; connectionsPerMinute?: number; dataDir?: string; entry?: string } = {}): Promise<LocalRelay> {
  const dir = mkdtempSync(join(tmpdir(), "agetor-relay-build-"));
  await Bun.write(join(dir, "relay.js"), await buildRelay(opts.entry));
  const options = {
    modulesRoot: dir,
    modules: [{ type: "ESModule", path: join(dir, "relay.js") }],
    compatibilityDate: COMPATIBILITY_DATE,
    cf: false, // it would fetch a sample request from Cloudflare
    durableObjects: { MAILBOX: { className: "MailboxObject", useSQLite: true } },
    ratelimits: { CONNECTIONS: { namespace_id: "1", simple: { limit: opts.connectionsPerMinute ?? 100_000, period: 60 } } },
    bindings: opts.limits ? { LIMITS: JSON.stringify(opts.limits) } : {},
    ...(opts.dataDir ? { resourcePersistencePath: opts.dataDir } : {}),
  };
  const child = Bun.spawn(["node", join(import.meta.dir, "serve.mjs"), JSON.stringify(options)], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const { value } = await child.stdout.getReader().read();
  const port = Number(new TextDecoder().decode(value));
  if (!port) throw new Error("the relay did not start");
  return {
    url: `ws://127.0.0.1:${port}`,
    async stop() {
      await child.stdin.end();
      await child.exited;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
