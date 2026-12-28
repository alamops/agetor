/** Runs the built gateway in workerd, the runtime Cloudflare uses, on this machine, with a stand-in for Apple. */
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toBase64 } from "../../../packages/remote-protocol/src/bytes.ts";
import { buildGateway } from "../scripts/build.ts";
import type { Limits } from "../src/config.ts";

export const COMPATIBILITY_DATE = "2026-12-01";
export const TEAM_ID = "TESTTEAM01";
export const TOPIC = "dev.example.companion";
export const KEY_IDS = { development: "TESTDEVKEY", production: "TESTPRODKY" };

/** What Apple got. */
export interface ApplePush {
  host: string;
  path: string;
  headers: Record<string, string>;
  body: { aps: Record<string, unknown> & { alert: { title: string } }; sealed: string };
}

export async function apnsKeyPair(): Promise<{ p8: string; publicKey: CryptoKey }> {
  const { privateKey, publicKey } = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", privateKey));
  return { p8: `-----BEGIN PRIVATE KEY-----\n${toBase64(der).replace(/.{64}/g, "$&\n")}\n-----END PRIVATE KEY-----\n`, publicKey };
}

export const newTokenKey = () => toBase64(crypto.getRandomValues(new Uint8Array(32)));

export interface Settings {
  limits?: Partial<Limits>;
  switches?: unknown;
  requestsPerMinute?: number;
  registrationsPerMinute?: number;
  tokenKeys?: Record<`TOKEN_KEY_${number}`, string>;
  /** Overrides any setting or secret; `undefined` leaves it out. */
  env?: Record<string, string | undefined>;
  /** Where the database is, to start again on the same one. */
  dataDir?: string;
}

export type LocalGateway = Awaited<ReturnType<typeof startGateway>>;

export async function startGateway(settings: Settings = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agetor-push-gateway-"));
  await Bun.write(join(dir, "gateway.js"), await buildGateway());

  const pushes: ApplePush[] = [];
  /** What Apple answers, first one first; 200 when there is none left. */
  const answers: Array<{ status: number; reason?: string; before?: () => Promise<unknown> }> = [];
  const apple = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const headers = Object.fromEntries(req.headers);
      pushes.push({ host: headers["x-was-for"]!, path: new URL(req.url).pathname, headers, body: (await req.json()) as ApplePush["body"] });
      const { status, reason, before } = answers.shift() ?? { status: 200 };
      await before?.();
      return new Response(reason ? JSON.stringify({ reason }) : null, { status });
    },
  });

  const keys = { development: await apnsKeyPair(), production: await apnsKeyPair() };
  const env = {
    APNS_TEAM_ID: TEAM_ID,
    APNS_TOPIC: TOPIC,
    APNS_KEY_ID_DEVELOPMENT: KEY_IDS.development,
    APNS_KEY_ID_PRODUCTION: KEY_IDS.production,
    [`APNS_P8_${KEY_IDS.development}`]: keys.development.p8,
    [`APNS_P8_${KEY_IDS.production}`]: keys.production.p8,
    ...(settings.tokenKeys ?? { TOKEN_KEY_1: newTokenKey() }),
    ...(settings.limits ? { LIMITS: JSON.stringify(settings.limits) } : {}),
    ...(settings.switches ? { SWITCHES: JSON.stringify(settings.switches) } : {}),
    ...settings.env,
  };
  const options = {
    modulesRoot: dir,
    modules: [{ type: "ESModule", path: join(dir, "gateway.js") }],
    compatibilityDate: COMPATIBILITY_DATE,
    cf: false, // it would fetch a sample request from Cloudflare
    d1Databases: { DB: "push-gateway" },
    ratelimits: {
      REQUESTS: { namespace_id: "1", simple: { limit: settings.requestsPerMinute ?? 100_000, period: 60 } },
      REGISTRATIONS: { namespace_id: "2", simple: { limit: settings.registrationsPerMinute ?? 100_000, period: 60 } },
    },
    bindings: Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined)),
    resourcePersistencePath: settings.dataDir ?? join(dir, "data"),
  };
  const child = Bun.spawn(["node", join(import.meta.dir, "serve.mjs"), JSON.stringify(options), apple.url.origin], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const { value } = await child.stdout.getReader().read();
  const { gateway, control } = JSON.parse(new TextDecoder().decode(value)) as { gateway: string; control: string };

  const ask = async (path: string, body: unknown) => {
    const res = await fetch(control + path, { method: "POST", body: JSON.stringify(body) });
    if (!res.ok) throw new Error(await res.text());
    return (await res.json()) as unknown;
  };
  const sql = async <T>(query: string, ...values: unknown[]) => (await ask("/sql", { sql: query, values })) as T[];

  const migrations = join(import.meta.dir, "../migrations");
  const [{ tables }] = (await sql<{ tables: number }>("SELECT count(*) AS tables FROM sqlite_master WHERE name = 'registrations'")) as [{ tables: number }];
  if (tables === 0) {
    for (const file of readdirSync(migrations).sort()) {
      const statements = readFileSync(join(migrations, file), "utf8").replace(/--.*$/gm, "").split(";");
      for (const statement of statements) if (statement.trim()) await sql(statement);
    }
  }

  return {
    url: gateway,
    pushes,
    answers,
    applePublicKeys: { development: keys.development.publicKey, production: keys.production.publicKey },
    dataDir: options.resourcePersistencePath,
    sql,
    runSchedule: () => ask("/scheduled", null),
    async stop() {
      await child.stdin.end();
      await child.exited;
      await apple.stop(true);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
