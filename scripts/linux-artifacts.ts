/**
 * The file names a Linux build produces and a Linux release publishes. Kept in
 * one pure module so `build-linux.ts`, `upload-release.ts` and the release
 * workflow agree, and so the names are testable without a build
 * (`scripts/linux-artifacts.test.ts`).
 *
 * Electrobun names every artifact `<channel>-linux-<arch>-<file>`, and its
 * updater fetches `<baseUrl>/<channel>-linux-<arch>-update.json`, so those
 * names must not change. `download` is our own unversioned copy of the
 * installer, so a website can link at
 * `releases/latest/download/Agetor-linux-x64.tar.gz` without per-release edits.
 */

export type LinuxArch = "x64" | "arm64";

export const LINUX_ARCHES: readonly LinuxArch[] = ["x64", "arm64"];

/** Electrobun's arch name for a Node `process.arch`, or null when Agetor ships no Linux build for it. */
export function linuxArch(nodeArch: string): LinuxArch | null {
  if (nodeArch === "x64") return "x64";
  if (nodeArch === "arm64") return "arm64";
  return null;
}

export interface LinuxArtifactNames {
  /** Electrobun's first-install archive: a self-extracting `installer` and a README. */
  installer: string;
  /** The updater bundle Electrobun's updater downloads. */
  updateBundle: string;
  /** The updater manifest. */
  updateJson: string;
  /** Unversioned copy of `installer` for a stable download link. */
  download: string;
}

export function linuxArtifactNames(channel: string, arch: LinuxArch): LinuxArtifactNames {
  const prefix = `${channel}-linux-${arch}`;
  // Electrobun names the app `Agetor` on stable and `Agetor-<channel>` on any
  // other channel (`getAppFileName` in electrobun's shared naming).
  const app = channel === "stable" ? "Agetor" : `Agetor-${channel}`;
  return {
    installer: `${prefix}-${app}-Setup.tar.gz`,
    updateBundle: `${prefix}-${app}.tar.zst`,
    updateJson: `${prefix}-update.json`,
    download: `Agetor-linux-${arch}.tar.gz`,
  };
}

/** The standalone CLI's asset name for a Linux arch (`scripts/build-cli.ts` names it after the Bun target). */
export function linuxCliAssetName(arch: LinuxArch): string {
  return `agetor-linux-${arch}`;
}

/**
 * Every Linux asset a stable release may carry, for every arch: the desktop
 * app's four files and the CLI with its checksum. `upload-release.ts` uploads
 * the ones present in the artifacts folder.
 */
export function linuxReleaseAssetNames(): string[] {
  const out: string[] = [];
  for (const arch of LINUX_ARCHES) {
    const n = linuxArtifactNames("stable", arch);
    out.push(n.download, n.installer, n.updateBundle, n.updateJson);
    out.push(linuxCliAssetName(arch), `${linuxCliAssetName(arch)}.sha256`);
  }
  return out;
}
