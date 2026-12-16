import { homedir } from "node:os";
import path from "node:path";
import { nonBlankRootValue } from "../shared/harness-config-root.ts";
import { IS_WINDOWS } from "./platform.ts";

/**
 * The environment a Claude launch runs with, and where that launch reads: the pure helpers `spawnClaudeOnHost`
 * (`agents.ts`) hands the agent host. They moved here from the earlier Claude driver; the rules did not change.
 */

/**
 * Build the env every spawned claude session runs with: the caller-supplied
 * env (model / effort / CLAUDE_CONFIG_DIR vars from `buildCommand`) with two
 * agetor pins layered on top.
 *
 *   - **PATH** is re-injected from the current process, so the agent sees the
 *     freshly-rehydrated PATH of this core even if the environment that started it carried a stale copy.
 *   - **CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1** forces claude's classic
 *     (inline) renderer regardless of the user's saved `tui` setting (Claude
 *     Code v2.1.89+ has an opt-in fullscreen mode and the spawned claude reads the user's global settings).
 *     Per the docs this var takes precedence over `CLAUDE_CODE_NO_FLICKER` and the `tui` setting.
 *     Docs: https://code.claude.com/docs/en/fullscreen
 *
 * Both pins come AFTER the caller spread on purpose: agetor's classic-renderer
 * guarantee must not be silently overridable by a harness-level env that set
 * `CLAUDE_CODE_NO_FLICKER`.
 */
export function buildClaudeSessionEnv(callerEnv: Record<string, string>): Record<string, string> {
  return {
    ...callerEnv,
    PATH: process.env.PATH ?? "",
    CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN: "1",
  };
}

/**
 * Make a session's config dir the one the transcript reader reads. `configDir` is the
 * harness's own pin (`claudeConfigDirOverrideFor`: its env map's
 * `CLAUDE_CONFIG_DIR`, else its `home`). Without one, claude would inherit
 * whatever environment the process that started it carried, while the readers (`claudeConfigDirFor`) assume this
 * process's `CLAUDE_CONFIG_DIR`. So pin this process's value, or unset it so claude
 * falls back to `<HOME>/.claude` (HOME being the env map's, if it sets one).
 * Setting it to `<HOME>/.claude` explicitly is not equivalent: claude then
 * reads `.claude.json` inside that dir instead of `<HOME>/.claude.json`, and
 * hashes the value into a different macOS keychain service, which logs the
 * account out (review R-M1). With a pin, `configDir` always wins: a harness
 * `env` map that names a different `CLAUDE_CONFIG_DIR` would send claude to
 * a folder the transcript reader, the session scan and the liveness probe never read.
 * Without a pin, a caller env that already names a config dir is left alone.
 * A blank value anywhere counts as unset, like the resolvers in
 * harness-config-root.ts.
 */
export function pinClaudeConfigDir(
  argv: readonly string[],
  env: Record<string, string>,
  configDir: string | null,
  processEnv: Record<string, string | undefined> = process.env,
): { argv: string[]; env: Record<string, string> } {
  if (nonBlankRootValue(configDir)) return { argv: [...argv], env: { ...env, CLAUDE_CONFIG_DIR: configDir } };
  if (nonBlankRootValue(env.CLAUDE_CONFIG_DIR)) return { argv: [...argv], env };
  const own = processEnv.CLAUDE_CONFIG_DIR;
  const { CLAUDE_CONFIG_DIR: _blank, ...rest } = env;
  if (nonBlankRootValue(own)) return { argv: [...argv], env: { ...rest, CLAUDE_CONFIG_DIR: own } };
  // Windows has no `/usr/bin/env`; pass an explicit empty value, which the
  // CLI treats as unset (all of agetor's own resolvers do too).
  if (IS_WINDOWS) return { argv: [...argv], env: { ...rest, CLAUDE_CONFIG_DIR: "" } };
  // `env` execs claude in place, so the process id stays claude's.
  return { argv: ["/usr/bin/env", "-u", "CLAUDE_CONFIG_DIR", ...argv], env: rest };
}

/**
 * The directories a claude launched with `launch` (the output of
 * `pinClaudeConfigDir`) reads, modelled on the CLI itself: the config dir is
 * `CLAUDE_CONFIG_DIR`, else `<HOME>/.claude`; `.claude.json` sits in
 * `CLAUDE_CONFIG_DIR`, else in `<HOME>`. HOME is the launch env's, else
 * `realHome` (Agetor's own). The transcript reader reads the session JSONL from `configDir`, and the parity test pins
 * these to `claudeConfigDirFor` / `claudeJsonDirFor` for every account shape.
 */
export function claudeReadRootsForLaunch(
  launch: { argv: readonly string[]; env: Record<string, string> },
  realHome: string = homedir(),
): { configDir: string; claudeJsonDir: string } {
  const unset = launch.argv[0] === "/usr/bin/env" && launch.argv[1] === "-u" && launch.argv[2] === "CLAUDE_CONFIG_DIR";
  const pinned = unset ? undefined : launch.env.CLAUDE_CONFIG_DIR;
  const home = nonBlankRootValue(launch.env.HOME) ? launch.env.HOME : realHome;
  if (nonBlankRootValue(pinned)) return { configDir: pinned, claudeJsonDir: pinned };
  return { configDir: path.join(home, ".claude"), claudeJsonDir: home };
}
