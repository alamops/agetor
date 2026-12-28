/** Reads the deployment's settings. Anything wrong throws: a typing mistake must stop the gateway, not lift a limit. */
import type { PushTokenFields } from "../../../packages/remote-protocol/src/push-gateway.ts";
import { ApnsKey } from "./apns-key.ts";
import type { Env } from "./env.ts";
import { parseRange, type AddressRange } from "./ranges.ts";
import { Vault } from "./vault.ts";

export const DEFAULT_LIMITS = {
  /** For one registration. */
  pushesPerMinute: 10,
  pushesPerHour: 60,
  /** One phone registers once for each of its Macs. One more takes the place of the one unused for longest. */
  registrationsPerToken: 20,
  /** A registration unused for this long is deleted. */
  unusedDays: 90,
};
export type Limits = typeof DEFAULT_LIMITS;

export interface Switches {
  pauseRegistrations: boolean;
  pausePushes: boolean;
  /** Address ranges that get no answer but 403, each until a time. */
  blocked: Array<{ range: AddressRange; until: number }>;
}

export interface Config {
  topic: string;
  apnsKeys: Record<PushTokenFields["environment"], ApnsKey>;
  vault: Vault;
  limits: Limits;
  switches: Switches;
}

/** Its message names settings, never a value, so it can be shown. */
export class ConfigError extends Error {}

function fail(message: string): never {
  throw new ConfigError(message);
}

function jsonObject(name: string, json: string | undefined): Record<string, unknown> {
  if (!json) return {};
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    fail(`${name} is not JSON`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(`${name} must be a JSON object`);
  return value as Record<string, unknown>;
}

export function parseLimits(json: string | undefined): Limits {
  const given = jsonObject("LIMITS", json);
  for (const [name, value] of Object.entries(given)) {
    if (!Object.hasOwn(DEFAULT_LIMITS, name)) fail(`LIMITS has an unknown limit: ${name}`);
    if (!Number.isSafeInteger(value) || (value as number) <= 0) fail(`LIMITS.${name} must be a positive whole number`);
  }
  return { ...DEFAULT_LIMITS, ...given };
}

export function parseSwitches(json: string | undefined): Switches {
  const { pauseRegistrations = false, pausePushes = false, blocked = [], ...unknown } = jsonObject("SWITCHES", json);
  for (const name of Object.keys(unknown)) fail(`SWITCHES has an unknown switch: ${name}`);
  if (typeof pauseRegistrations !== "boolean" || typeof pausePushes !== "boolean") fail("SWITCHES: a pause is true or false");
  if (!Array.isArray(blocked)) fail("SWITCHES.blocked must be a list");
  return {
    pauseRegistrations,
    pausePushes,
    blocked: blocked.map((entry: { range?: unknown; until?: unknown } | null) => {
      const range = typeof entry?.range === "string" ? parseRange(entry.range) : null;
      const until = typeof entry?.until === "string" ? Date.parse(entry.until) : NaN;
      if (!range || Number.isNaN(until)) fail('SWITCHES.blocked needs entries like {"range":"203.0.113.0/24","until":"2027-01-31T00:00:00Z"}');
      return { range, until };
    }),
  };
}

export async function readConfig(env: Env): Promise<Config> {
  for (const name of ["DB", "REQUESTS", "REGISTRATIONS"] as const) if (!env[name]) fail(`the binding ${name} is missing`);
  const setting = (name: "APNS_TEAM_ID" | "APNS_TOPIC" | "APNS_KEY_ID_DEVELOPMENT" | "APNS_KEY_ID_PRODUCTION") => env[name] || fail(`${name} is missing`);
  const teamId = setting("APNS_TEAM_ID");
  const apnsKey = async (idSetting: "APNS_KEY_ID_DEVELOPMENT" | "APNS_KEY_ID_PRODUCTION") => {
    const keyId = setting(idSetting);
    const p8 = env[`APNS_P8_${keyId}`] || fail(`the secret APNS_P8_<key id> for ${idSetting} is missing`);
    return await ApnsKey.read(teamId, keyId, p8).catch(() => fail(`the secret APNS_P8_<key id> for ${idSetting} is not a .p8 key`));
  };
  const tokenKeys = new Map<number, string>();
  for (const [name, value] of Object.entries(env)) {
    const version = /^TOKEN_KEY_([1-9]\d*)$/.exec(name)?.[1];
    if (version) tokenKeys.set(Number(version), value as string);
  }
  if (tokenKeys.size === 0) fail("the secret TOKEN_KEY_1 is missing");
  return {
    topic: setting("APNS_TOPIC"),
    apnsKeys: { development: await apnsKey("APNS_KEY_ID_DEVELOPMENT"), production: await apnsKey("APNS_KEY_ID_PRODUCTION") },
    vault: await Vault.open(tokenKeys).catch(() => fail("a TOKEN_KEY secret is not 32 bytes in base64")),
    limits: parseLimits(env.LIMITS),
    switches: parseSwitches(env.SWITCHES),
  };
}
