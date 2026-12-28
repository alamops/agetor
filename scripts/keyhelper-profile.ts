// Whether a provisioning profile lets macOS start the key helper. A profile that doesn't match the signature is no error for codesign or
// the notary service: macOS kills the helper as it starts ("No matching profile found"), so the build and the release check look themselves.

import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export const KEYHELPER_BUNDLE_ID = "dev.agetor.mac.keyhelper";

export interface KeyHelperProfile {
  /** `<App ID prefix>.<bundle id>`. */
  appId: string | null;
  /** Only a Developer ID (or an in-house) profile runs on every Mac. */
  allDevices: boolean;
  keychainGroups: string[];
  /** SHA-1 of each certificate that may sign, as `security find-identity` prints them. */
  certificates: string[];
}

export const certificateSha1 = (der: Uint8Array): string => createHash("sha1").update(der).digest("hex").toUpperCase();

/** Reads a decoded profile (`security cms -D -i <profile>`). */
export function parseKeyHelperProfile(plist: string): KeyHelperProfile {
  const array = (key: string) => new RegExp(`<key>${key}</key>\\s*<array>([\\s\\S]*?)</array>`).exec(plist)?.[1] ?? "";
  return {
    appId: /<key>com\.apple\.application-identifier<\/key>\s*<string>([^<]*)<\/string>/.exec(plist)?.[1] ?? null,
    allDevices: /<key>ProvisionsAllDevices<\/key>\s*<true\s*\/>/.test(plist),
    keychainGroups: [...array("keychain-access-groups").matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]!),
    certificates: [...array("DeveloperCertificates").matchAll(/<data>([\s\S]*?)<\/data>/g)].map((m) => certificateSha1(Buffer.from(m[1]!, "base64"))),
  };
}

/** Why macOS would refuse a helper signed by `team` with the certificate `signedWith`, or an empty list. */
export function keyHelperProfileProblems(profile: KeyHelperProfile, team: string, signedWith: string): string[] {
  const wanted = `${team}.${KEYHELPER_BUNDLE_ID}`;
  const allows = (pattern: string) => pattern === wanted || (pattern.endsWith("*") && wanted.startsWith(pattern.slice(0, -1)));
  const problems: string[] = [];
  if (!profile.appId || !allows(profile.appId)) problems.push(`the profile is for the App ID ${profile.appId ?? "(none)"}, not ${wanted}`);
  if (!profile.allDevices) problems.push("the profile is not of the type Developer ID");
  if (!profile.keychainGroups.some(allows)) problems.push(`the profile does not allow the keychain group ${wanted}`);
  if (!profile.certificates.includes(signedWith)) {
    problems.push(`the helper is signed with the certificate ${signedWith}, but the profile allows only ${profile.certificates.join(", ") || "(none)"}`);
  }
  return problems;
}

/** SHA-1 of the certificate a signed bundle was signed with, or null when it has none. `run` runs `codesign`. */
export async function signingCertificate(app: string, run: (cmd: string[]) => Promise<unknown>): Promise<string | null> {
  const dir = await mkdtemp(path.join(tmpdir(), "agetor-signing-cert-"));
  try {
    await run(["codesign", "-d", `--extract-certificates=${path.join(dir, "cert")}`, app]);
    return certificateSha1(await readFile(path.join(dir, "cert0")));
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
