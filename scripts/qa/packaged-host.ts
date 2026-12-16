#!/usr/bin/env bun
// Packaged-app checks of the agent host (docs/plans/agent-host-claude-sdk.md T32, docs/qa/agent-host-qa.md).
//
//   bun scripts/qa/packaged-host.ts <k6|k7|k8|k9|k12|terminal|all|build> [options]     (--help lists the options)
//
// One subcommand per case of docs/specs/session-survival.md "Kill tests". Each starts real tasks on the T24 stubs, does the step of the
// case (quit the app, Force Quit it, stop the job through launchd, open it over the background core, update it from one canary build to
// the next, stop everything and quit), compares with the expectations in packaged-host-lib.ts, and saves logs, timings and a screenshot
// under artifacts/qa/packaged-host/. A step that cannot run here prints `SKIPPED: <case>: <reason>` and exits 3. Exit codes: 0 every check
// passed, 1 a check failed, 2 bad usage, 3 something was skipped.
//
// Nothing here signs for release, notarises, publishes or touches ~/.agetor. A packaged canary uses ~/.agetor-dev and port 4318 (its own
// defaults); the source target uses a temp folder. A process is signalled only by a pid this run started or recorded from a host state file.

import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ARTIFACTS_DIR } from "../artifacts-dir.ts";
import { runCase, type Outcome, type RunEnv } from "./packaged-host-cases.ts";
import { copyApp, readAppFacts, readUpdateFacts, REPO } from "./packaged-host-harness.ts";
import {
  CASES, EXIT, artifactsBase, buildEnv, exitCodeFor, formatSkip, notarizeBlocksBuild, parseArgs, pickSigningIdentity, timestampForPath, usageText,
  type ParsedArgs,
} from "./packaged-host-lib.ts";

// -- build -------------------------------------------------------------------------------------------------------------------------

function newestAppIn(buildDir: string): string | null {
  let best: { p: string; t: number } | null = null;
  try {
    for (const d of readdirSync(buildDir)) {
      if (!d.startsWith("canary-")) continue;
      for (const f of readdirSync(path.join(buildDir, d))) {
        if (!f.endsWith(".app")) continue;
        const p = path.join(buildDir, d, f);
        const t = statSync(p).mtimeMs;
        if (best === null || t > best.t) best = { p, t };
      }
    }
  } catch {
    return null;
  }
  return best?.p ?? null;
}

function runBuild(repo: string, env: Record<string, string>, logFile: string): number {
  const script = process.platform === "win32" ? "build:win:canary" : "build:canary";
  console.log(`$ (cd ${repo} && bun run ${script})   log: ${logFile}`);
  const r = spawnSync("bun", ["run", script], { cwd: repo, env, encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
  writeFileSync(logFile, `${r.stdout ?? ""}\n${r.stderr ?? ""}`);
  return r.status ?? 1;
}

/** Two canary builds for K9. Build A looks for updates at the local server and is kept as an app; build B's update artifacts are what the server serves. */
async function buildCommand(args: ParsedArgs, base: string): Promise<number> {
  const platform = process.platform;
  if (platform !== "darwin" && platform !== "win32") {
    console.log(formatSkip("build", `canary builds exist for macOS and Windows only (this is ${platform})`));
    return EXIT.SKIPPED;
  }
  const env = buildEnv(process.env, args.updatePort);
  if (platform === "darwin") {
    if (!env.ELECTROBUN_DEVELOPER_ID) {
      const found = spawnSync("security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" });
      const identity = found.status === 0 ? pickSigningIdentity(found.stdout) : null;
      if (identity === null) {
        console.log(formatSkip("build", "no `Developer ID Application` signing identity in the keychain and ELECTROBUN_DEVELOPER_ID is not set: a macOS canary build is signed with this machine's identity"));
        return EXIT.SKIPPED;
      }
      env.ELECTROBUN_DEVELOPER_ID = identity;
    }
    const blocked = notarizeBlocksBuild(readFileSync(path.join(REPO, "electrobun.config.ts"), "utf8"), env);
    if (blocked !== null) {
      console.log(formatSkip("build", blocked));
      return EXIT.SKIPPED;
    }
  }
  const out = path.resolve(args.out ?? path.join(base, `builds-${timestampForPath(new Date())}`));
  const repoB = path.resolve(args.repoB ?? REPO);
  const repoA = REPO;
  console.log(`build A from ${repoA}, build B from ${repoB}; update address http://127.0.0.1:${args.updatePort}; output ${out}`);
  if (args.dryRun) {
    console.log("WOULD BUILD: two canary builds, signed with this machine's identity, not notarised, not published");
    return EXIT.PASS;
  }
  mkdirSync(path.join(out, "a"), { recursive: true });
  mkdirSync(path.join(out, "update"), { recursive: true });

  // Build A: keep the app (build B overwrites build/ and artifacts/).
  if (runBuild(repoA, env, path.join(out, "build-a.log")) !== 0) {
    console.error("build A failed; see build-a.log");
    return EXIT.FAIL;
  }
  let appA: string | null = null;
  if (platform === "darwin") {
    const app = newestAppIn(path.join(repoA, "build"));
    if (app === null) {
      console.error("build A finished but no canary .app was found under build/");
      return EXIT.FAIL;
    }
    appA = path.join(out, "a", path.basename(app));
    copyApp(app, appA);
  } else {
    const zip = readdirSync(path.join(repoA, ARTIFACTS_DIR)).find((f) => /^canary-win-.*Agetor-Setup\.zip$/.test(f));
    if (!zip) {
      console.error("build A finished but no canary Agetor-Setup.zip was found");
      return EXIT.FAIL;
    }
    appA = path.join(out, "a", zip);
    copyFileSync(path.join(repoA, ARTIFACTS_DIR, zip), appA);
  }

  // Build B: its update artifacts are what the local server serves.
  const startB = Date.now();
  if (runBuild(repoB, env, path.join(out, "build-b.log")) !== 0) {
    console.error("build B failed; see build-b.log");
    return EXIT.FAIL;
  }
  const artifactsB = path.join(repoB, ARTIFACTS_DIR);
  const fresh = readdirSync(artifactsB).filter((f) => f.startsWith("canary-") && statSync(path.join(artifactsB, f)).mtimeMs >= startB - 1000);
  if (fresh.length === 0) {
    console.error(`build B finished but ${artifactsB} holds no new canary-* artifact`);
    return EXIT.FAIL;
  }
  for (const f of fresh) copyFileSync(path.join(artifactsB, f), path.join(out, "update", f));
  const hashA = platform === "darwin" ? readAppFacts(appA, platform)?.hash ?? null : null;
  const hashB = readUpdateFacts(path.join(out, "update"))?.hash ?? null;
  console.log(`build A: ${appA}${hashA ? ` (hash ${hashA})` : ""}`);
  console.log(`build B: ${path.join(out, "update")} (${fresh.length} file(s)${hashB ? `, hash ${hashB}` : ""})`);
  if (hashA !== null && hashA === hashB) {
    console.log(formatSkip("build", `build B has the same bundle hash as build A (${hashA}): K9 has nothing to update to; build B from a checkout that differs (--repo-b)`));
    return EXIT.SKIPPED;
  }
  console.log(`\nrun K9 with:\n  bun scripts/qa/packaged-host.ts k9 --app ${JSON.stringify(appA)} --update-dir ${JSON.stringify(path.join(out, "update"))} --update-port ${args.updatePort}`);
  return EXIT.PASS;
}

// -- main ----------------------------------------------------------------------------------------------------------------------------

export async function main(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    console.error(`error: ${parsed.error}\n\n${usageText()}`);
    return EXIT.USAGE;
  }
  const args = parsed.args;
  if (args.help) {
    console.log(usageText());
    return EXIT.PASS;
  }
  const base = artifactsBase(REPO, args.artifactsDir);
  if (args.command === "build") return buildCommand(args, base);

  const env: RunEnv = { args, baseDir: base, platform: process.platform, now: () => new Date() };
  if (!args.dryRun) mkdirSync(base, { recursive: true });
  const names = args.command === "all" ? [...CASES] : [args.command];
  const outcomes: Outcome[] = [];
  for (const name of names) outcomes.push(...(await runCase(env, name)));

  console.log("\nsummary:");
  for (const o of outcomes) {
    const label = `${o.name}${o.variant ? ` [${o.variant}]` : ""}`;
    console.log(`  ${(o.planned ? "PLANNED" : o.verdict).padEnd(7)} ${label}${o.detail && o.verdict !== "SKIPPED" ? ` — ${o.detail}` : ""}${o.dir ? `\n          evidence: ${o.dir}` : ""}`);
  }
  const code = exitCodeFor(outcomes);
  if (code === EXIT.SKIPPED) console.log(`exit ${EXIT.SKIPPED}: at least one step could not run on this machine (see the SKIPPED lines above)`);
  return code;
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
