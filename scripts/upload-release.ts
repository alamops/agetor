#!/usr/bin/env bun
// Publishes the artifacts/ folder to a GitHub Release on alamops/agetor:
//
//   1. Creates a release tagged v<package.json#version>, or replaces all
//      assets if the tag already exists. The release row itself is never
//      deleted — the auto-updater's `releases/latest/download/...` URL keys
//      off it, so destroying it briefly would 404 anyone polling at the
//      wrong moment.
//   2. Uploads:
//        - artifacts/Agetor-arm64.dmg                    (first-install DMG)
//        - artifacts/<channel>-macos-arm64-Agetor.app.tar.zst  (updater bundle)
//        - artifacts/<channel>-macos-arm64-update.json   (updater manifest)
//      The DMG is intentionally unversioned so agetor.dev can link at
//      releases/latest/download/Agetor-arm64.dmg without per-release edits.
//      A Windows or Linux build uploads its own assets the same way (the
//      Linux names are in scripts/linux-artifacts.ts), and only the names it
//      built are replaced, so one platform never removes another's.
//   3. Each filename is preserved verbatim — Electrobun's updater fetches
//      <baseUrl>/<channel>-macos-arm64-update.json and expects an exact match.
//
// Auth: requires GITHUB_TOKEN with `contents:write` on the target repo (a
// fine-grained PAT scoped to alamops/agetor is enough). Read from env or
// from .env.local via bun's auto-loader.

import { existsSync, statSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { ARTIFACTS_DIR } from "./artifacts-dir.ts";
import { LINUX_ARCHES, linuxArtifactNames, linuxCliAssetName } from "./linux-artifacts.ts";

const REPO = "alamops/agetor";
const API = "https://api.github.com";
const VERSION = (await Bun.file("package.json").json()).version as string;
const TAG = `v${VERSION}`;
const TOKEN = process.env.GITHUB_TOKEN;

function fail(msg: string): never {
  console.error(`[upload-release] ${msg}`);
  process.exit(1);
}

if (!TOKEN) fail("GITHUB_TOKEN not set — add it to .env.local (fine-grained PAT with contents:write).");

interface ReleaseRecord {
  id: number;
  html_url: string;
  upload_url: string;
  body: string | null;
  assets: { id: number; name: string }[];
}

async function gh(path: string, init: RequestInit = {}, opts: { silent?: boolean } = {}): Promise<Response> {
  const url = path.startsWith("http") ? path : `${API}${path}`;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    Authorization: `Bearer ${TOKEN}`,
    ...((init.headers as Record<string, string> | undefined) ?? {}),
  };
  const res = await fetch(url, { ...init, headers });
  if (res.ok) return res;
  if (opts.silent) return res; // caller will inspect status (e.g. 404 on tag lookup).
  const body = await res.text().catch(() => "");
  fail(`GitHub API ${init.method ?? "GET"} ${path} → ${res.status}: ${body.slice(0, 400)}`);
}

async function findExistingRelease(tag: string): Promise<ReleaseRecord | null> {
  const res = await gh(`/repos/${REPO}/releases/tags/${encodeURIComponent(tag)}`, {}, { silent: true });
  if (res.status === 404) return null;
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    fail(`unexpected status looking up tag ${tag}: ${res.status} ${body.slice(0, 300)}`);
  }
  return (await res.json()) as ReleaseRecord;
}

async function createRelease(tag: string, body: string | undefined): Promise<ReleaseRecord> {
  // `target_commitish: "main"` is belt-and-suspenders: release.ts now
  // pushes the annotated tag *before* this script runs, so GitHub sees
  // the tag already exists and associates with it (target_commitish is
  // ignored on that path). If a future caller invokes this script
  // standalone — without a pushed tag — `target_commitish` makes GitHub
  // auto-create the tag at the current main HEAD instead of falling
  // through to the API's implicit default. Doesn't fix the v0.0.3-style
  // race on its own (you'd still want the bump pushed first) but
  // documents the intent for the next reader.
  const res = await gh(`/repos/${REPO}/releases`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      tag_name: tag,
      target_commitish: "main",
      name: tag,
      body: body ?? "",
      draft: false,
      prerelease: false,
      generate_release_notes: false,
    }),
  });
  return (await res.json()) as ReleaseRecord;
}

async function updateReleaseBody(releaseId: number, body: string): Promise<void> {
  await gh(`/repos/${REPO}/releases/${releaseId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ body }),
  });
}

async function deleteAsset(assetId: number): Promise<void> {
  await gh(`/repos/${REPO}/releases/assets/${assetId}`, { method: "DELETE" });
}

async function uploadAsset(release: ReleaseRecord, filePath: string): Promise<void> {
  const name = basename(filePath);
  const size = statSync(filePath).size;
  // upload_url is templated: ".../assets{?name,label}" — strip the template
  // before appending our own query string.
  const baseUpload = release.upload_url.replace(/\{[^}]*\}$/, "");
  const url = `${baseUpload}?name=${encodeURIComponent(name)}`;
  // GitHub's upload endpoint occasionally returns 502/503 on multi-MB
  // bodies, which is wasteful to redo on top of a ~3-min notarization. We
  // retry 5xx with exponential backoff but NOT 4xx — a 422 ("asset already
  // exists") would not get better on retry, and a 401/403 means the token
  // is wrong and we want to surface that fast.
  const body = await readFile(filePath);
  const MAX_ATTEMPTS = 3;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${TOKEN}`,
        "Content-Type": "application/octet-stream",
        "Content-Length": String(size),
      },
      body,
    });
    if (res.ok) {
      const mb = (size / (1024 * 1024)).toFixed(1);
      console.log(`  ✓ ${name} (${mb} MB)`);
      return;
    }
    const detail = await res.text().catch(() => "");
    if (res.status >= 500 && attempt < MAX_ATTEMPTS) {
      const backoffMs = 1000 * attempt;
      console.error(
        `[upload-release] ${name} attempt ${attempt}/${MAX_ATTEMPTS} got ${res.status} — retrying in ${backoffMs}ms`,
      );
      await new Promise((r) => setTimeout(r, backoffMs));
      continue;
    }
    fail(`asset upload failed for ${name}: ${res.status} ${detail.slice(0, 300)}`);
  }
}

async function main() {
  const artifactsDir = ARTIFACTS_DIR;
  if (!existsSync(artifactsDir)) fail(`${artifactsDir}/ does not exist — run the platform build first.`);
  const files = await readdir(artifactsDir);

  // Pick the platform bundle(s) present. A macOS host produces the DMG +
  // .app.tar.zst + update.json; a Windows host produces the Setup zip +
  // Agetor.tar.zst + update.json. A release may carry either or both (a
  // maintainer can upload the other platform's artifacts into the same
  // artifacts/ folder before running this). Filenames are pinned by the
  // build scripts, so a hardcoded shape is fine here.
  const mac = {
    dmg: files.find((f) => f === "Agetor-arm64.dmg"),
    tar: files.find((f) => f === "stable-macos-arm64-Agetor.app.tar.zst"),
    update: files.find((f) => f === "stable-macos-arm64-update.json"),
  };
  const win = {
    exe: files.find((f) => f === "Agetor.exe"),
    zip: files.find((f) => /^stable-win-x64-Agetor-Setup.*\.zip$/.test(f))
      ?? files.find((f) => f === "Agetor-win-x64.zip"),
    tar: files.find((f) => f === "stable-win-x64-Agetor.tar.zst"),
    update: files.find((f) => f === "stable-win-x64-update.json"),
  };
  // A Linux build produces one set per arch (x64 on ubuntu-latest, arm64 on an
  // arm runner); each set present must be whole (scripts/linux-artifacts.ts).
  const linux = LINUX_ARCHES.map((arch) => {
    const n = linuxArtifactNames("stable", arch);
    return {
      arch,
      download: files.find((f) => f === n.download),
      installer: files.find((f) => f === n.installer),
      tar: files.find((f) => f === n.updateBundle),
      update: files.find((f) => f === n.updateJson),
    };
  }).filter((l) => l.download || l.installer || l.tar || l.update);
  const hasMac = !!(mac.dmg || mac.tar || mac.update);
  const hasWin = !!(win.exe || win.zip || win.tar || win.update);
  const hasLinux = linux.length > 0;
  if (!hasMac && !hasWin && !hasLinux) fail(`no macOS, Windows or Linux bundle in ${artifactsDir}/ — run a build first.`);
  const missing: string[] = [];
  if (hasMac) {
    if (!mac.dmg) missing.push("DMG");
    if (!mac.tar) missing.push("macOS update bundle (.app.tar.zst)");
    if (!mac.update) missing.push("macOS update.json");
  }
  if (hasWin) {
    if (!win.exe) missing.push("Windows GUI app (Agetor.exe)");
    if (!win.zip) missing.push("Windows installer (.zip)");
    if (!win.tar) missing.push("Windows update bundle (Agetor.tar.zst)");
    if (!win.update) missing.push("Windows update.json");
  }
  for (const l of linux) {
    if (!l.download) missing.push(`Linux ${l.arch} download (${linuxArtifactNames("stable", l.arch).download})`);
    if (!l.installer) missing.push(`Linux ${l.arch} installer (.tar.gz)`);
    if (!l.tar) missing.push(`Linux ${l.arch} update bundle (Agetor.tar.zst)`);
    if (!l.update) missing.push(`Linux ${l.arch} update.json`);
  }
  if (missing.length) fail(`missing ${missing.join(", ")} in ${artifactsDir}/.`);

  // CLI assets (built by `bun run build:cli`). Optional — a bundle-only release
  // still works — but a normal release ships the installer for each built
  // platform so …/latest/download/install.sh (and install.ps1) stays current.
  // Filenames are stable across releases, so the unversioned URLs never change.
  const cliAssets = [
    "agetor-arm64",
    "agetor-arm64.sha256",
    "install.sh",
    "agetor-cli-windows-x64.exe",
    "agetor-cli-windows-x64.exe.sha256",
    "core-worker.js",
    "core-worker.js.sha256",
    "install.ps1",
    ...LINUX_ARCHES.flatMap((arch) => [linuxCliAssetName(arch), `${linuxCliAssetName(arch)}.sha256`]),
  ].filter((n) => files.includes(n));
  if (!cliAssets.length) {
    console.warn(
      "[upload-release] no CLI assets in artifacts/ — run 'bun run build:cli' to ship the installers",
    );
  }

  const platformAssets = [
    mac.dmg, mac.tar, mac.update,
    win.exe, win.zip, win.tar, win.update,
    ...linux.flatMap((l) => [l.download, l.installer, l.tar, l.update]),
  ].filter((n): n is string => !!n);
  const toUpload = [...platformAssets, ...cliAssets].map((n) => join(artifactsDir, n));

  const notes = process.env.AGETOR_RELEASE_NOTES;

  console.log(`[upload-release] target: ${REPO} @ ${TAG}`);
  let release = await findExistingRelease(TAG);
  if (release) {
    // Releasing a hotfix on the same tag would otherwise 422 with
    // "already_exists" per-asset. Replace only the assets this run is about to
    // upload, so publishing one platform never deletes the other platform's
    // assets from the same release. Never delete the release itself, since the
    // auto-updater's URL keys off the tag.
    const names = new Set(toUpload.map((f) => basename(f)));
    const stale = release.assets.filter((a) => names.has(a.name));
    if (stale.length) {
      console.log(`[upload-release] replacing ${stale.length} existing asset(s)`);
      for (const a of stale) await deleteAsset(a.id);
    } else {
      console.log("[upload-release] keeping existing assets; adding new ones");
    }
    // Only seed the body on re-cut if the existing release has no manually
    // edited notes — clobbering hand-written highlights on a hotfix re-upload
    // would be a nasty surprise. Set AGETOR_RELEASE_NOTES_FORCE=1 to override.
    if (notes) {
      const hasManualBody = !!release.body?.trim();
      if (!hasManualBody) {
        console.log("[upload-release] seeding release notes (existing body empty)");
        await updateReleaseBody(release.id, notes);
      } else if (process.env.AGETOR_RELEASE_NOTES_FORCE) {
        console.log("[upload-release] overwriting release notes (FORCE=1)");
        await updateReleaseBody(release.id, notes);
      } else {
        console.log("[upload-release] keeping existing release notes (set AGETOR_RELEASE_NOTES_FORCE=1 to overwrite)");
      }
    }
  } else {
    console.log(`[upload-release] creating release ${TAG}`);
    release = await createRelease(TAG, notes);
  }

  // The old CLI asset name looked like the desktop app. Remove it when the
  // renamed CLI is being published so users aren't offered a console binary
  // where they expect the GUI.
  if (hasWin) {
    for (const asset of release.assets) {
      if (asset.name === "agetor-windows-x64.exe" || asset.name === "agetor-windows-x64.exe.sha256") {
        await deleteAsset(asset.id);
      }
    }
  }

  for (const f of toUpload) await uploadAsset(release, f);
  console.log(`\n✓ release published: ${release.html_url}`);
}

await main();
