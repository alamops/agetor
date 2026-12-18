import { describe, expect, test } from "bun:test";
import { linuxArch, linuxArtifactNames, linuxCliAssetName, linuxReleaseAssetNames } from "./linux-artifacts.ts";

describe("Linux release asset names (docs/architecture/linux.md)", () => {
  test("follow Electrobun's <channel>-linux-<arch>- prefix, which its updater fetches", () => {
    expect(linuxArtifactNames("stable", "x64")).toEqual({
      installer: "stable-linux-x64-Agetor-Setup.tar.gz",
      updateBundle: "stable-linux-x64-Agetor.tar.zst",
      updateJson: "stable-linux-x64-update.json",
      download: "Agetor-linux-x64.tar.gz",
    });
    // Off stable, Electrobun suffixes the app name with the channel.
    expect(linuxArtifactNames("canary", "arm64")).toEqual({
      installer: "canary-linux-arm64-Agetor-canary-Setup.tar.gz",
      updateBundle: "canary-linux-arm64-Agetor-canary.tar.zst",
      updateJson: "canary-linux-arm64-update.json",
      download: "Agetor-linux-arm64.tar.gz",
    });
  });

  test("the CLI is named after its Bun target, as scripts/build-cli.ts names it", () => {
    expect(linuxCliAssetName("x64")).toBe("agetor-linux-x64");
    expect(linuxCliAssetName("arm64")).toBe("agetor-linux-arm64");
  });

  test("only x64 and arm64 are shipped", () => {
    expect(linuxArch("x64")).toBe("x64");
    expect(linuxArch("arm64")).toBe("arm64");
    expect(linuxArch("ia32")).toBeNull();
  });

  test("a release carries the app and the CLI for both arches, and no canary file", () => {
    const names = linuxReleaseAssetNames();
    expect(names).toContain("Agetor-linux-arm64.tar.gz");
    expect(names).toContain("agetor-linux-x64.sha256");
    expect(names.some((n) => n.startsWith("canary-"))).toBe(false);
    expect(new Set(names).size).toBe(names.length);
  });
});
