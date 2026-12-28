import { describe, expect, test } from "bun:test";
import { fromHex, utf8 } from "./bytes.ts";
import { ParseError } from "./messages.ts";
import { readRemoteConfig, RemoteConfigError, signRemoteConfig, type RemoteConfig } from "./remote-config.ts";
import vectors from "../vectors/agetor-remote-config.json";

interface Case { name: string; file: string; newerThan?: number; loopback?: boolean }
const publicKeys = vectors.publicKeys.map(fromHex);
const read = (c: Case) => readRemoteConfig(utf8(c.file), { publicKeys, newerThan: c.newerThan, allowLoopback: c.loopback });

describe("the signed address file", () => {
  for (const c of vectors.accepted) {
    test(`accepts ${c.name}`, () => expect(read(c)).toEqual(c.config as RemoteConfig));
  }

  for (const c of vectors.refused) {
    test(`refuses ${c.name}`, () => {
      let error: unknown;
      try {
        read(c);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(RemoteConfigError);
      expect((error as RemoteConfigError).code).toBe(c.code as RemoteConfigError["code"]);
    });
  }

  test("a file passes only with a key the reader was given, so a staging file never passes in a release build", () => {
    const file = vectors.accepted[0]!;
    expect(() => readRemoteConfig(utf8(file.file), { publicKeys: [publicKeys[1]!] })).toThrow(RemoteConfigError);
    expect(() => readRemoteConfig(utf8(file.file), { publicKeys: [] })).toThrow(RemoteConfigError);
  });

  test("the signer refuses what a reader would refuse", () => {
    const config = vectors.accepted[0]!.config as RemoteConfig;
    expect(() => signRemoteConfig({ ...config, relayUrl: "ws://127.0.0.1:1" }, new Uint8Array(32).fill(1))).toThrow(ParseError);
  });
});
