// How to start the agent host in the runtime this process runs in (docs/plans/agent-host-claude-sdk.md T13,
// P5, P12, F1, F20, F26). The launcher (`launcher.ts`, T21) calls `resolveHostCommand`, awaits
// `prepareHostRuntime` (`runtime-copy.ts`, asynchronous: the copy is about 100 MB) on `argv[0]` and spawns
// the result through `coreSpawn` with the data folder as the working directory. On Windows that copy is
// `<dataDir>/host-runtime/<build>-<runtime>/agetor-host.exe`: the runtime is part of the folder name because
// the app's bun.exe and the compiled agetor.exe of one build are two runtimes. This file only decides; it
// spawns nothing, copies nothing and reads no environment.
//
// The order, first match wins:
//   1. `override`: an explicit argv prefix. The test seam, and the one place a caller can say "run this".
//   2. The bundled `daemon/agent-host.js`, run by the running bun: the desktop app and the background
//      core (headless.js) find it at `<exeDir>/../Resources/app/daemon/` (macOS app and Windows app
//      share that layout, as for the core worker, `worker-entry.ts`) or beside their own bundle.
//   3. The compiled `agetor` re-running itself: `<agetor> __agent-host --data-dir <dir> --id <id>`.
//   4. The source file `src/bun/host/main.ts` run by bun: a source checkout and the tests.
//
// A compiled binary is recognised by its main module living in Bun's virtual file system. A compiled
// binary never takes a script path as its first argument, so it never takes step 2.

import { existsSync } from "node:fs";
import path from "node:path";

/** The hidden `agetor` subcommand that runs the compiled binary as an agent host (`src/cli/index.ts`). */
export const AGENT_HOST_SUBCOMMAND = "__agent-host";

/** The bundle `scripts/build-daemon-bundle.ts` writes and `electrobun.config.ts` copies into `daemon/`. */
export const AGENT_HOST_BUNDLE = "agent-host.js";

export type HostCommandSource = "override" | "bundled" | "compiled-cli" | "source";

export interface HostCommand {
  /** The full command: the runtime first, then what it runs, then the host's own arguments. */
  argv: string[];
  /** The working directory the host must start in: the data folder, never the app folder (F20). */
  cwdHint: string;
  /** Which step of the order matched. */
  source: HostCommandSource;
  /** Whether `argv[0]` is a runtime a Windows launch copies to `<dataDir>/host-runtime/<build>-<runtime>/` first (`await prepareHostRuntime`). False for an override. */
  copyRuntime: boolean;
}

export interface ResolveHostCommandOptions {
  dataDir: string;
  id: string;
  /** Step 1. The command to run in place of discovery, without the host's arguments. */
  override?: readonly string[] | null;
  /** The host's own arguments, after the runtime and script. Default: `--data-dir <dataDir> --id <id>`. */
  args?: readonly string[];
  /** The running runtime. Default `process.execPath`. */
  execPath?: string;
  /** The main module of this process. Default `Bun.main`. */
  mainPath?: string;
  /** The folder of this module (or of the bundle holding it). Default `import.meta.dir`. */
  moduleDir?: string;
  /** Default `fs.existsSync`. */
  exists?: (file: string) => boolean;
}

export class HostCommandNotFoundError extends Error {
  readonly tried: string[];
  constructor(tried: string[]) {
    super(`Cannot find a way to start the agent host: looked for ${tried.join(", ")}`);
    this.name = "HostCommandNotFoundError";
    this.tried = tried;
  }
}

/** True when `mainPath` is inside a `bun build --compile` binary (`/$bunfs/…`, or `B:\~BUN\…` on Windows). */
export function isCompiledMain(mainPath: string): boolean {
  return mainPath.startsWith("/$bunfs/") || /^[A-Za-z]:[\\/]~BUN[\\/]/.test(mainPath);
}

export function resolveHostCommand(opts: ResolveHostCommandOptions): HostCommand {
  const exists = opts.exists ?? existsSync;
  const execPath = opts.execPath ?? process.execPath;
  const mainPath = opts.mainPath ?? Bun.main;
  const moduleDir = opts.moduleDir ?? import.meta.dir;
  const tail = [...(opts.args ?? ["--data-dir", opts.dataDir, "--id", opts.id])];
  const result = (prefix: readonly string[], source: HostCommandSource): HostCommand => ({
    argv: [...prefix, ...tail],
    cwdHint: opts.dataDir,
    source,
    copyRuntime: source !== "override",
  });

  if (opts.override && opts.override.length > 0) return result(opts.override, "override");

  const compiled = isCompiledMain(mainPath);
  const tried: string[] = [];

  if (!compiled) {
    const exeDir = path.dirname(execPath);
    const bundled = [
      path.resolve(exeDir, "..", "Resources", "app", "daemon", AGENT_HOST_BUNDLE),
      path.join(moduleDir, AGENT_HOST_BUNDLE),
    ];
    for (const candidate of bundled) {
      if (exists(candidate)) return result([execPath, candidate], "bundled");
      tried.push(candidate);
    }
  }

  if (compiled) return result([execPath, AGENT_HOST_SUBCOMMAND], "compiled-cli");

  const source = path.join(moduleDir, "main.ts");
  if (exists(source)) return result([execPath, source], "source");
  tried.push(source);
  throw new HostCommandNotFoundError(tried);
}
