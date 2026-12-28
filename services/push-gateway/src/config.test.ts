import { describe, expect, test } from "bun:test";
import { apnsKeyPair, newTokenKey } from "../test/start.ts";
import { ConfigError, DEFAULT_LIMITS, parseLimits, parseSwitches, readConfig } from "./config.ts";
import type { Env } from "./env.ts";

const good = async () => ({
  DB: {},
  REQUESTS: {},
  REGISTRATIONS: {},
  APNS_TEAM_ID: "TEAM",
  APNS_TOPIC: "dev.example.companion",
  APNS_KEY_ID_DEVELOPMENT: "DEV",
  APNS_KEY_ID_PRODUCTION: "PROD",
  APNS_P8_DEV: (await apnsKeyPair()).p8,
  APNS_P8_PROD: (await apnsKeyPair()).p8,
  TOKEN_KEY_2: `${newTokenKey()}\n`,
  TOKEN_KEY_10: newTokenKey(),
});
const read = (env: Record<string, unknown>) => readConfig(env as unknown as Env);

test("new records use the highest token key", async () => {
  expect((await read(await good())).vault.currentVersion).toBe(10);
});

test("a setting that is missing or wrong is named, and its value is not shown", async () => {
  const env = await good();
  const without = (...names: string[]) => Object.fromEntries(Object.entries(env).filter(([name]) => !names.includes(name)));
  for (const [settings, message] of [
    [without("APNS_TOPIC"), "APNS_TOPIC"],
    [without("APNS_P8_PROD"), "APNS_KEY_ID_PRODUCTION"],
    [without("REGISTRATIONS"), "REGISTRATIONS"],
    [{ ...env, APNS_P8_DEV: "secret-value" }, "APNS_KEY_ID_DEVELOPMENT"],
    [without("TOKEN_KEY_2", "TOKEN_KEY_10"), "TOKEN_KEY_1"],
    [{ ...env, TOKEN_KEY_2: "secret-value" }, "TOKEN_KEY"],
    [{ ...env, TOKEN_KEY_2: "c2hvcnQ=" }, "TOKEN_KEY"],
  ] as const) {
    const error = await read(settings).then(() => null, (e: unknown) => e as Error);
    expect(error).toBeInstanceOf(ConfigError);
    expect(error!.message).toContain(message);
    expect(error!.message).not.toContain("secret-value");
  }
});

describe("limits and switches", () => {
  test("a limit can be changed alone, and anything else is refused", () => {
    expect(parseLimits(undefined)).toEqual(DEFAULT_LIMITS);
    expect(parseLimits('{"pushesPerHour":5}')).toEqual({ ...DEFAULT_LIMITS, pushesPerHour: 5 });
    for (const bad of ["x", "[]", "null", '{"pushesPerHuor":5}', '{"pushesPerHour":0}', '{"pushesPerHour":"5"}', '{"pushesPerHour":1.5}']) {
      expect(() => parseLimits(bad)).toThrow(ConfigError);
    }
  });

  test("switches are off unless they are set, and anything else is refused", () => {
    expect(parseSwitches(undefined)).toEqual({ pauseRegistrations: false, pausePushes: false, blocked: [] });
    expect(parseSwitches('{"pausePushes":true}').pausePushes).toBe(true);
    for (const bad of [
      '{"pause":true}',
      '{"pausePushes":"yes"}',
      '{"blocked":{}}',
      '{"blocked":[null]}',
      '{"blocked":[{"range":"203.0.113.0/24"}]}',
      '{"blocked":[{"range":"203.0.113.0/33","until":"2027-01-31T00:00:00Z"}]}',
      '{"blocked":[{"range":"203.0.113.0/24","until":"soon"}]}',
    ]) {
      expect(() => parseSwitches(bad)).toThrow(ConfigError);
    }
  });
});
