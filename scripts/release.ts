#!/usr/bin/env bun
// Manual release orchestrator. Run from the maintainer's laptop:
//
//   bun run release                              # patch bump; macOS + Windows + Linux
//   bun run release minor                        # minor bump; every platform
//   bun run release 1.2.3 --platforms macos      # macOS only
//   bun run release --platforms windows,linux    # trigger the Windows and Linux builds only
//   AGETOR_RELEASE_WINDOWS=0 bun run release     # no Windows (AGETOR_RELEASE_LINUX=0: no Linux)
//
// "Every platform" means: this host builds its own platform, and the script
// pushes a `<platform>-build-<version>` tag for each other platform it can
// hand off (`windows-build-*` runs Release Windows, `linux-build-*` runs
// Release Linux; Electrobun cannot cross-build the desktop app). macOS cannot
// be handed off (signing and notarization): off a Mac the macOS half is
// skipped with a warning; run the same version on a Mac to add it.
//
// Pipeline:
//   1. Preflight   — clean working tree, on main, signing + GitHub creds present.
//   2. Bump        — package.json + electrobun.config.ts move in lockstep.
//   3. Build       — host platform: vendor steps → vite → electrobun (signed + notarized on macOS).
//   4. Verify      — macOS codesign / spctl / stapler checks.
//   5. Commit/tag  — commit the bump, tag v<version>, push commit + tag.
//   6. Upload      — create the GitHub Release for the host platform's assets.
//   7. Hand off    — push windows-build-<version> / linux-build-<version> so
//                    those workflows build/upload to the same release.
//
// Order rationale: bump first so the build sees the new version. Build +
// verify must pass before any commit/tag, so a failed build leaves main
// clean (same guarantee as before). The commit + tag + push then runs
// *before* upload — earlier shape ran upload first to keep main clean on
// upload failure, but GitHub's `POST /releases` auto-creates the tag at
// the remote's main HEAD if it doesn't exist, which was the pre-bump
// commit. The local "real" tag (pointing at the bump commit) then
// collided on push and the release shipped with a remote tag at the
// wrong sha. Doing commit+tag+push first means GitHub sees the tag
// already exists and just associates with it.
//
// If the build fails mid-way, revert the working tree with:
//
//   git checkout -- package.json electrobun.config.ts
//
// and rerun. If commit/tag/push or upload fails *after* the bump landed
// in main, rerun with `bun run release <current-version>` — the
// applyVersion no-bump path skips the commit and lets you re-attempt
// the failed downstream step.

import { accessSync, constants, existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { ARTIFACTS_DIR } from "./artifacts-dir.ts";
import { parseReleasePlatforms, triggerTagFor, type ReleasePlatform } from "./release-platforms.ts";
import { linuxArch, linuxArtifactNames } from "./linux-artifacts.ts";

const PKG = "package.json";
const CFG = "electrobun.config.ts";

type BumpKind = "patch" | "minor" | "major";

function fail(msg: string): never {
  console.error(`\n[release] ${msg}\n`);
  process.exit(1);
}

async function run(cmd: string[], opts: { capture?: boolean; allowFail?: boolean } = {}): Promise<string> {
  const p = Bun.spawn(cmd, {
    stdout: opts.capture ? "pipe" : "inherit",
    stderr: opts.capture ? "pipe" : "inherit",
    env: process.env,
  });
  const out = opts.capture ? await new Response(p.stdout).text() : "";
  const err = opts.capture ? await new Response(p.stderr).text() : "";
  const code = await p.exited;
  if (code !== 0 && !opts.allowFail) {
    if (opts.capture) console.error((out + err).trim());
    fail(`command failed (${code}): ${cmd.join(" ")}`);
  }
  return out.trim();
}

function releaseHost(): ReleasePlatform | null {
  if (process.platform === "darwin") return "macos";
  if (process.platform === "win32") return "windows";
  if (process.platform === "linux") return "linux";
  return null;
}

function parseArg(arg: string | undefined): { kind: BumpKind } | { explicit: string } {
  if (!arg || arg === "patch") return { kind: "patch" };
  if (arg === "minor" || arg === "major") return { kind: arg };
  if (/^\d+\.\d+\.\d+$/.test(arg)) return { explicit: arg };
  fail(`unknown version arg "${arg}" — expected patch|minor|major|X.Y.Z`);
}

async function preflight(opts: { needToken: boolean; needMacSigning: boolean }): Promise<void> {
  // Clean working tree — we modify package.json + electrobun.config.ts and
  // commit them later; any stray uncommitted edit would ride along.
  const status = await run(["git", "status", "--porcelain"], { capture: true });
  if (status) {
    fail(`working tree is dirty — commit or stash first:\n${status}`);
  }

  // Default branch check is a guard rail, not a hard rule — override with
  // AGETOR_RELEASE_ALLOW_ANY_BRANCH=1 for hotfix branches if you really mean it.
  const branch = await run(["git", "rev-parse", "--abbrev-ref", "HEAD"], { capture: true });
  if (branch !== "main" && !process.env.AGETOR_RELEASE_ALLOW_ANY_BRANCH) {
    fail(`not on main (current: ${branch}). Set AGETOR_RELEASE_ALLOW_ANY_BRANCH=1 to override.`);
  }

  // GitHub upload needs a token. Same env var the upload script reads — pre-check
  // here so we fail before the ~3-min build/notarize, not after. A trigger-only
  // run (e.g. --platforms windows on macOS) lets the platform's workflow use its
  // own GITHUB_TOKEN, so no local token is needed.
  if (opts.needToken && !process.env.GITHUB_TOKEN) {
    fail("GITHUB_TOKEN not set — add to .env.local (fine-grained PAT with contents:write on alamops/agetor).");
  }

  // Signing creds — electrobun build will fail without these on macOS, but a
  // friendly message up front saves a few minutes of confusion. Windows and
  // Linux builds are unsigned (SmartScreen prompts once on Windows); GITHUB_TOKEN
  // above is the only release credential there.
  if (opts.needMacSigning) {
    const requiredSigning = [
      "ELECTROBUN_DEVELOPER_ID",
      "ELECTROBUN_APPLEAPIKEY",
      "ELECTROBUN_APPLEAPIISSUER",
      "ELECTROBUN_APPLEAPIKEYPATH",
    ];
    const missing = requiredSigning.filter((k) => !process.env[k]);
    if (missing.length) {
      fail(`missing signing env vars: ${missing.join(", ")} — set in .env.local (see .env.example).`);
    }

    // The Companion's key helper needs a Developer ID provisioning profile for its data-protection keychain access group, and its
    // signature must carry it: without one the helper is ad hoc and notarization fails after a full build. The profile lives OUTSIDE the
    // repo (it names the owner's team); a local `bun run build` falls back to an ad-hoc helper with a warning, a release never does.
    const profile = process.env.AGETOR_KEYHELPER_PROFILE;
    if (!profile) {
      fail(
        "AGETOR_KEYHELPER_PROFILE is not set — point it at the Developer ID .provisionprofile for dev.agetor.mac.keyhelper "
          + "(created in the Apple Developer portal, kept outside the repo) in .env.local. See docs/architecture/remote-gateway.md § Release.",
      );
    }
    try {
      accessSync(profile, constants.R_OK);
    } catch {
      fail(`AGETOR_KEYHELPER_PROFILE is not readable: ${profile} — check the path and its permissions.`);
    }
  }
}

async function applyVersion(target: { kind: BumpKind } | { explicit: string }): Promise<{ from: string; to: string; bumped: boolean }> {
  const pkgRaw = await readFile(PKG, "utf8");
  const pkg = JSON.parse(pkgRaw) as { version?: unknown };
  if (typeof pkg.version !== "string") fail(`${PKG} is missing a string "version" field`);
  const m = (pkg.version as string).match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!m) fail(`${PKG} version "${pkg.version}" is not semver major.minor.patch`);
  const [, maj, min, pat] = m;
  const current = pkg.version as string;

  let next: string;
  if ("explicit" in target) {
    next = target.explicit;
  } else if (target.kind === "patch") {
    next = `${maj}.${min}.${Number(pat) + 1}`;
  } else if (target.kind === "minor") {
    next = `${maj}.${Number(min) + 1}.0`;
  } else {
    next = `${Number(maj) + 1}.0.0`;
  }

  // No-bump path: explicit version that already matches package.json. Used
  // for the first release of a newly-initialized version, or to re-cut a
  // build at the current version. We skip writing files (and therefore the
  // bump commit later) so the repo stays clean.
  if (next === current) {
    return { from: current, to: next, bumped: false };
  }

  // Pre-validate the config edit before writing the json (same shape as the
  // old bump-patch.ts) so a stray hand-edit in electrobun.config.ts surfaces
  // before we touch either file.
  const cfgRaw = await readFile(CFG, "utf8");
  const cfgRe = new RegExp(`version:\\s*"${current.replace(/\./g, "\\.")}"`);
  if (!cfgRe.test(cfgRaw)) fail(`could not find \`version: "${current}"\` in ${CFG}`);

  pkg.version = next;
  await writeFile(PKG, JSON.stringify(pkg, null, 2) + "\n");
  await writeFile(CFG, cfgRaw.replace(cfgRe, `version: "${next}"`));

  return { from: current, to: next, bumped: true };
}

async function tagExists(tag: string): Promise<{ local: boolean; remote: boolean }> {
  const local = (await run(["git", "tag", "--list", tag], { capture: true })).trim() === tag;
  const remoteOut = await run(["git", "ls-remote", "--tags", "origin", tag], { capture: true });
  const remote = remoteOut.includes(`refs/tags/${tag}`);
  return { local, remote };
}

// Previous release tag, sorted semver-descending, ignoring the tag we're about
// to publish (handles the no-bump re-cut where vX.Y.Z already exists). The
// semver-strict filter keeps stray tags (`v-internal`, `viewer`, `v0.1-beta`)
// from sorting to the top and producing a nonsense `git log` range.
async function previousTag(currentTag: string): Promise<string | null> {
  const out = await run(["git", "tag", "--list", "v*", "--sort=-version:refname"], { capture: true });
  const tags = out
    .split("\n")
    .map((t) => t.trim())
    .filter((t) => /^v\d+\.\d+\.\d+$/.test(t))
    .filter((t) => t !== currentTag);
  return tags[0] ?? null;
}

// Auto-generated release notes: commits since the previous tag, one bullet per
// subject line, dropping merge commits and the script's own `release vX.Y.Z`
// bump commits. If there's no previous tag (first ever release) we list every
// commit on the current branch.
//
// A release that needs more than a list has a file of its own,
// docs/release-notes/<tag>.md, which goes in front of it.
async function generateNotes(currentTag: string): Promise<string> {
  const file = `${import.meta.dir}/../docs/release-notes/${currentTag}.md`;
  const intro = existsSync(file) ? `${(await readFile(file, "utf8")).trim()}\n\n` : "";
  const prev = await previousTag(currentTag);
  const range = prev ? `${prev}..HEAD` : "HEAD";
  const log = await run(
    ["git", "log", range, "--no-merges", "--pretty=format:- %s"],
    { capture: true },
  );
  const lines = log
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^- release v\d+\.\d+\.\d+/i.test(l));
  // When prev is null, range = HEAD covers every commit in the repo, so
  // `lines` is only ever empty on the no-bump re-cut path where prev..HEAD has
  // nothing new — hence the message references `prev` directly.
  if (!lines.length) return `${intro}No changes since ${prev ?? "previous release"}.`;
  const header = prev ? `Changes since ${prev}:` : "Changes:";
  return `${intro}${header}\n\n${lines.join("\n")}`;
}

const WORKFLOWS: Record<"windows" | "linux", { name: string; file: string }> = {
  windows: { name: "Windows", file: "release-windows.yml" },
  linux: { name: "Linux", file: "release-linux.yml" },
};

async function triggerWorkflow(platform: "windows" | "linux", version: string): Promise<void> {
  const trigger = triggerTagFor(platform, version);
  const wf = WORKFLOWS[platform];
  console.log(`[release] triggering the ${wf.name} release (${trigger})…`);
  // Replace a stale trigger tag: delete it first, then push the new one, so a
  // retry is a real tag-creation push event even if the tag already exists.
  await run(["git", "push", "origin", `:refs/tags/${trigger}`], { capture: true, allowFail: true });
  await run(["git", "tag", "-f", trigger]);
  await run(["git", "push", "--force", "origin", `refs/tags/${trigger}`]);
  console.log(`[release] ${wf.name} workflow queued:`);
  console.log(`  https://github.com/alamops/agetor/actions/workflows/${wf.file}`);
}

async function main() {
  const host = releaseHost();
  if (!host) fail("release supports macOS, Windows and Linux hosts only.");

  let selection;
  try {
    selection = parseReleasePlatforms(process.argv.slice(2), process.env, host);
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e));
  }
  if (selection.positionals.length > 1) {
    fail(`unexpected argument "${selection.positionals[1]}" — expected one version (patch|minor|major|X.Y.Z).`);
  }
  const target = parseArg(selection.positionals[0]);
  const wantsMac = selection.platforms.includes("macos");
  const hostBuild = selection.platforms.includes(host);
  // Platforms this host hands off to their own workflow (never macOS: it needs a Mac to sign and notarize).
  const handOff = selection.platforms.filter((p): p is "windows" | "linux" => p !== host && p !== "macos");

  // Only a Mac can produce a signed/notarized macOS app. Refuse an explicit
  // macOS-only run elsewhere, but let the default build the rest and say what
  // is missing instead of failing the whole release.
  if (host !== "macos" && wantsMac && selection.platforms.length === 1) {
    fail(
      "macOS releases must run on macOS (signing/notarization cannot be cross-built). "
        + `Use --platforms ${host} here, or run this version on a Mac.`,
    );
  }
  if (host !== "macos" && wantsMac) {
    console.warn(
      `[release] note: macOS assets are not built on ${host} — run the same version on a Mac to add the DMG.`,
    );
  }

  console.log(`[release] platforms: ${selection.platforms.join(", ")} (host: ${host})`);
  console.log("[release] preflight…");
  await preflight({ needToken: hostBuild, needMacSigning: host === "macos" && hostBuild });

  const { from, to, bumped } = await applyVersion(target);
  if (bumped) {
    console.log(`[release] version ${from} → ${to}`);
  } else {
    console.log(`[release] releasing current version ${to} (no bump)`);
  }

  // Generate notes up front so a git-state issue (corrupt tag, bad range)
  // surfaces before the ~3-min build/notarize — same fail-fast philosophy as
  // preflight(). The bump commit hasn't landed yet, so the prev..HEAD range
  // captures real changes, not the bump itself.
  const notes = await generateNotes(`v${to}`);
  console.log(`[release] notes:\n${notes.split("\n").map((l) => `  ${l}`).join("\n")}`);

  if (hostBuild) {
    if (host === "windows") {
      console.log("[release] build:win…");
      await run(["bun", "run", "build:win"]);
    } else if (host === "linux") {
      console.log("[release] build:linux…");
      await run(["bun", "run", "build:linux"]);
    } else {
      console.log("[release] build:stable…");
      await run(["bun", "run", "build:stable"]);
    }

    console.log("[release] build:cli (standalone CLI binary + installer)…");
    await run(["bun", "run", "build:cli"]);

    if (host === "macos") {
      console.log("[release] verify…");
      await run(["bun", "scripts/verify-release.ts"]);
    } else if (host === "linux") {
      const arch = linuxArch(process.arch);
      if (!arch) fail(`no Linux build for ${process.arch}`);
      console.log("[release] verify the Linux app…");
      await run(["bun", "scripts/verify-release.ts", "--linux-bundle", `${ARTIFACTS_DIR}/${linuxArtifactNames("stable", arch).updateBundle}`]);
    }
  }

  // Commit + tag + push *before* upload. See the order-rationale block
  // at the top of this file for the v0.0.3 incident this guards against.
  // This also runs for a trigger-only run (e.g. --platforms windows,linux on
  // macOS): the platform workflows check out this tag.
  const tag = `v${to}`;
  if (bumped) {
    console.log(`[release] commit + tag ${tag}`);
    await run(["git", "add", PKG, CFG]);
    await run(["git", "commit", "-m", `release ${tag}`]);
    await run(["git", "tag", "-a", tag, "-m", `release ${tag}`]);
    console.log("[release] push commit + tag…");
    await run(["git", "push", "origin", "HEAD"]);
    await run(["git", "push", "origin", tag]);
  } else {
    const existing = await tagExists(tag);
    if (existing.local && !existing.remote) {
      console.log(`[release] pushing local tag ${tag} (remote missing)…`);
      await run(["git", "push", "origin", tag]);
    } else if (!existing.local && !existing.remote) {
      console.log(`[release] tag ${tag} on HEAD…`);
      await run(["git", "tag", "-a", tag, "-m", `release ${tag}`]);
      await run(["git", "push", "origin", tag]);
    } else {
      console.log(`[release] tag ${tag} already on remote — skipping`);
    }
  }

  if (hostBuild) {
    process.env.AGETOR_RELEASE_NOTES = notes;
    console.log("[release] upload to GitHub…");
    await run(["bun", "scripts/upload-release.ts"]);

    // Sanity check: the artifacts the auto-updater serves must end up where it
    // looks for them. We don't fetch them back — just point the user at the
    // release URL so they can eyeball it.
    const arch = linuxArch(process.arch);
    const expectedBundle = host === "windows"
      ? `${ARTIFACTS_DIR}/Agetor-win-x64.zip`
      : host === "linux"
        ? `${ARTIFACTS_DIR}/${linuxArtifactNames("stable", arch ?? "x64").download}`
        : `${ARTIFACTS_DIR}/Agetor-arm64.dmg`;
    if (!existsSync(expectedBundle)) {
      console.warn(`[release] note: ${expectedBundle} missing post-build — check the build output`);
    }
  }

  for (const platform of handOff) await triggerWorkflow(platform, to);

  if (hostBuild) {
    console.log(`\n✓ release v${to} published`);
    console.log(`  https://github.com/alamops/agetor/releases/tag/v${to}`);
  } else {
    console.log(`\n✓ release v${to} tagged (host assets not built in this run)`);
  }
  for (const platform of handOff) {
    const name = WORKFLOWS[platform].name;
    console.log(`  ${name} assets will be added by the Release ${name} workflow when it finishes.`);
  }
  if (host !== "macos" && wantsMac) {
    console.log("  macOS assets still need a run on macOS for this version.");
  }
}

await main();
