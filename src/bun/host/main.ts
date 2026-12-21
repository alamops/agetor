// The agent host process (docs/plans/agent-host-claude-sdk.md §3.1): one small detached process
// per agent. It reads `<id>.launch` and deletes it at once, starts the agent exactly once through
// the mode table below, keeps the append-only log, and serves the local socket. It never calls
// Agetor's API, never imports the database and holds none of Agetor's tokens.
//
// Rule 5, when the host exits: the agent exited and the `exit` record is written; `stop` finished;
// it was idle for `launch.idleMs` (`HostModeHandle.isBusy()` false); or `<id>.json` is gone,
// checked every 30 seconds, in which case it ends the agent first. Rule 6 (an `acp` agent with no
// core) lives in `acp-mode.ts`. Rule 7: everything is imported statically at the top of this file
// and its imports; there are no late imports, workers or file reads after start, because an update
// can delete the app bundle under a running host (F26).
//
// Any mode with no entry in `HOST_MODES` fails the launch with a `fail` record.

import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { setDisclaimSwitch } from "../disclaim.ts";
import { openReadNoFollow } from "../no-follow.ts";
import { acpMode } from "./acp-mode.ts";
import { resolveHostConfig, type HostConfig } from "./host-config.ts";
import { RecordTooLargeError, openHostLog, type HostLog } from "./log.ts";
import { ExtOpError, type HostModeFactory, type HostModeHandle } from "./mode.ts";
import { defaultTransport, ensureHostsDir, ensureSocketDir, hostPaths, plannedEndpoint } from "./paths.ts";
import { errText, oneshotMode, serverMode } from "./pipe-mode.ts";
import { readProcIdRetry } from "./process-tree.ts";
import {
  HOST_LAUNCH_FILE_UNREADABLE,
  endpointToString,
  isHostId,
  type HostCommand,
  type HostLaunch,
  type HostMode,
  type HostRecord,
  type HostRecordInput,
  type HostState,
} from "./protocol.ts";
import { startHostServer, type HostServer } from "./socket-server.ts";

/**
 * The mode table. `claude-sdk` and `usage` carry the Agent SDK (about 60 MB of resident memory once loaded),
 * so they are loaded when a host that needs them starts, never by the others. The specifier is a local file:
 * in the one-file bundle (`agent-host.js`) Bun inlines it as a module that is evaluated on first use, so
 * nothing is read from disk after start (rule 7, F26); in a source checkout it is read at that same moment.
 */
export const HOST_MODES: Partial<Record<HostMode, HostModeFactory>> = {
  "claude-sdk": async (ctx) => (await import("./claude-sdk-mode.ts")).claudeSdkMode(ctx),
  acp: acpMode,
  oneshot: oneshotMode,
  server: serverMode,
};

export { scrubHostEnv } from "./host-env.ts";
import { scrubHostEnv } from "./host-env.ts";

const MAX_LAUNCH_BYTES = 16 * 1024 * 1024;

/** Read `<id>.launch` through the no-follow helpers and delete it. Whatever happens it is gone
 *  afterwards: a link planted there is refused and removed (unlinking never follows it). */
export function readAndDeleteLaunch(launchPath: string): string {
  try {
    const fd = openReadNoFollow(launchPath, { maxBytes: MAX_LAUNCH_BYTES });
    try {
      const st = fstatSync(fd);
      if (process.platform !== "win32") {
        const uid = process.getuid?.();
        if (uid !== undefined && st.uid !== uid) throw new Error(`the launch file is owned by uid ${st.uid}`);
        if ((st.mode & 0o077) !== 0) throw new Error("the launch file is readable by others");
      }
      return readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } finally {
    try {
      unlinkSync(launchPath);
    } catch {
      /* not there */
    }
  }
}

function isStringRecord(v: unknown): v is Record<string, string> {
  return typeof v === "object" && v !== null && !Array.isArray(v) && Object.values(v).every((x) => typeof x === "string");
}

/** Validate a launch file's text; a string is the reason it is refused. */
export function parseLaunch(text: string, id: string): HostLaunch | string {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return "the launch file is not JSON";
  }
  if (typeof v !== "object" || v === null) return "the launch file is not an object";
  const l = v as Partial<HostLaunch>;
  if (l.v !== 1) return `the launch file has version ${String(l.v)}`;
  if (l.id !== id) return "the launch file is for another host id";
  if (typeof l.key !== "string" || l.key.length < 16) return "the launch file has no usable key";
  if (!["claude-sdk", "acp", "oneshot", "server"].includes(String(l.mode))) return `unknown host mode ${String(l.mode)}`;
  if (!Array.isArray(l.argv) || l.argv.length === 0 || !l.argv.every((a) => typeof a === "string")) return "the launch file has no argv";
  if (typeof l.cwd !== "string" || l.cwd === "") return "the launch file has no cwd";
  if (!isStringRecord(l.env)) return "the launch file's env is not a string map";
  if (typeof l.disclaim !== "object" || l.disclaim === null || typeof l.disclaim.on !== "boolean") return "the launch file has no disclaim setting";
  if (l.idleMs !== null && (typeof l.idleMs !== "number" || !(l.idleMs > 0))) return "the launch file's idleMs is not a positive number or null";
  if (l.first !== undefined && (typeof l.first?.msg !== "string" || typeof l.first?.text !== "string")) return "the launch file's first prompt is malformed";
  if (l.acp !== undefined && (!Array.isArray(l.acp.redact) || !l.acp.redact.every((s) => typeof s === "string"))) return "the launch file's redact list is malformed";
  return l as HostLaunch;
}

/** Is `<id>.json` gone? Only "no such file" says so: any other failure to look (too many open files, an
 *  I/O error, no permission) is not evidence, and a working agent is not ended for it. */
export function stateFileGone(statePath: string, lstat: (p: string) => unknown = lstatSync): boolean {
  try {
    lstat(statePath);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** Is the core's cancel marker there? Any answer but "no such file" counts as there: a host that is not sure does not start the agent. */
export function cancelMarkerPresent(cancelPath: string, lstat: (p: string) => unknown = lstatSync): boolean {
  try {
    lstat(cancelPath);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

function writeStateAtomic(statePath: string, state: HostState): void {
  const tmp = `${statePath}.${process.pid}.tmp`;
  // A stale or planted file at the temp name is removed (unlinking a link never follows it), and the
  // new one is created exclusively and without following a link.
  rmSync(tmp, { force: true });
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    writeFileSync(fd, JSON.stringify(state));
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, statePath);
}

export interface StartHostOptions {
  dataDir: string;
  id: string;
  /** Overrides on top of the defaults and, where allowed, the environment (tests). */
  config?: Partial<HostConfig>;
  /** The process environment the config is read from; default `process.env`. */
  env?: Record<string, string | undefined>;
  /** The mode table; default `HOST_MODES`. */
  modes?: Partial<Record<HostMode, HostModeFactory>>;
  now?: () => number;
  /** How the state file is looked at; tests inject failures. Default `lstatSync`. */
  lstat?: (p: string) => unknown;
}

export interface RunningHost {
  readonly id: string;
  /** Where it listens, once it does; null when the launch failed. */
  readonly endpoint: string | null;
  /** End the agent (gracefully where its mode knows how) and let the host exit. `leaderOnly`: see `HostModeHandle.stop`. */
  requestStop(opts?: { leaderOnly?: boolean }): Promise<void>;
  /** An error the host did not expect (an uncaught exception): record it as an `err` record and stop. */
  reportError(e: unknown): Promise<void>;
  /** Resolves with the process exit code once the host has finished: 0, or 1 after a fatal error. */
  readonly done: Promise<number>;
}

/**
 * Start a host. Resolves once the agent has been started (or failed to start); `done` resolves when
 * the host is finished. The caller (`hostMain`, or a test that runs the host in process) decides
 * whether the process exits.
 */
export async function startHost(opts: StartHostOptions): Promise<RunningHost> {
  const { dataDir, id } = opts;
  if (!isHostId(id)) throw new Error(`invalid host id: ${JSON.stringify(id)}`);
  const env = opts.env ?? process.env;
  const config = resolveHostConfig(env, opts.config);
  const paths = hostPaths(dataDir, id);
  ensureHostsDir(dataDir);

  // Rule 8: the host's own environment.
  const kept = scrubHostEnv(process.env);
  for (const k of Object.keys(process.env)) if (!(k in kept)) delete process.env[k];

  const log = openHostLog(paths.log, { now: opts.now });
  if (log.lastSeq > 0) {
    // This id has run before. Starting again would start a second agent for it (rule 7).
    log.close();
    rmSync(paths.launch, { force: true }); // a launch file left for it is never read: remove it
    throw new Error(`host ${id} already has a log; it will not start again`);
  }

  let resolveDone!: (code: number) => void;
  const done = new Promise<number>((r) => {
    resolveDone = r;
  });
  let server: HostServer | null = null;
  let stopPromise: Promise<void> | null = null;
  let fatalCode = 0;
  let finished = false;
  let stateTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const connectionListeners: Array<(connected: boolean) => void> = [];
  // The mode's handle once it has started; null when it never did. Commands and stop wait for it.
  let settleMode!: (h: HostModeHandle | null) => void;
  const modeReady = new Promise<HostModeHandle | null>((r) => {
    settleMode = r;
  });

  const finish = async (): Promise<void> => {
    if (finished) return;
    finished = true;
    if (stateTimer) clearTimeout(stateTimer);
    if (idleTimer) clearTimeout(idleTimer);
    try {
      await server?.close(config.exitFlushMs);
    } catch {
      /* closing */
    }
    log.close();
    resolveDone(fatalCode);
  };

  let leaderStopPromise: Promise<void> | null = null;
  const requestStop = (stopOpts?: { leaderOnly?: boolean }): Promise<void> => {
    if (stopOpts?.leaderOnly === true && stopPromise === null) {
      // A lingering one-shot agent: its own process only. What it started stays running: a full stop that reaches this host before it leaves
      // ends the rest, but the host leaves a moment after the agent, so after that nothing of Agetor's ends that group (docs/architecture/agent-host.md).
      leaderStopPromise ??= (async () => {
        try {
          await (await modeReady)?.stop({ leaderOnly: true });
        } catch (e) {
          process.stderr.write(`[host ${id}] stop failed: ${errText(e)}\n`);
        }
      })();
      return leaderStopPromise;
    }
    stopPromise ??= (async () => {
      await leaderStopPromise;
      try {
        await (await modeReady)?.stop();
      } catch (e) {
        process.stderr.write(`[host ${id}] stop failed: ${errText(e)}\n`);
      }
    })();
    return stopPromise;
  };

  /** A log write failed: nothing more can be recorded, so end the agent and go. */
  const fatal = (e: unknown): void => {
    if (fatalCode !== 0) return;
    fatalCode = 1;
    process.stderr.write(`[host ${id}] fatal: ${errText(e)}\n`);
    void requestStop().then(finish);
  };

  const safeLog: HostLog = Object.create(log, {
    append: {
      value(rec: HostRecordInput): HostRecord {
        try {
          return log.append(rec);
        } catch (e) {
          if (!(e instanceof RecordTooLargeError)) fatal(e); // too big is the caller's error, not a dead disk
          throw e;
        }
      },
    },
  });

  const reportError = (e: unknown): Promise<void> => {
    try {
      safeLog.append({ k: "err", line: `[host] unexpected error: ${errText(e)}` });
    } catch {
      /* fatal() has run, or the record could not be written */
    }
    process.stderr.write(`[host ${id}] unexpected error: ${errText(e)}\n`);
    return requestStop();
  };

  const failAndFinish = async (message: string): Promise<RunningHost> => {
    settleMode(null);
    try {
      log.append({ k: "fail", message });
    } catch {
      /* nothing can be recorded */
    }
    await finish();
    return { id, endpoint: null, requestStop, reportError, done };
  };

  // -- the launch file, read once and deleted ------------------------------------------------------
  let launch: HostLaunch;
  try {
    const parsed = parseLaunch(readAndDeleteLaunch(paths.launch), id);
    if (typeof parsed === "string") return await failAndFinish(parsed);
    launch = parsed;
  } catch (e) {
    return await failAndFinish(`${HOST_LAUNCH_FILE_UNREADABLE}: ${errText(e)}`);
  }

  const factory = (opts.modes ?? HOST_MODES)[launch.mode];
  if (!factory) return await failAndFinish(`this host has no ${launch.mode} mode`);

  // -- identity, socket, state -----------------------------------------------------------------------
  const own = await readProcIdRetry(process.pid, undefined, 8, 50);
  if (own === null || own === "lookup-failed") return await failAndFinish("could not read the host's own process identity");

  const uid = process.getuid?.() ?? 0;
  try {
    const transport = defaultTransport(config.transport ?? undefined);
    const planned = plannedEndpoint(dataDir, id, uid, transport, config.tmpBase ?? undefined);
    if (planned.kind === "unix") ensureSocketDir(dataDir, planned.path, uid, config.tmpBase ?? undefined);
    let lastActive = (opts.now ?? Date.now)();
    server = startHostServer({
      key: launch.key,
      log: safeLog,
      endpoint: planned,
      config: { handshakeMs: config.handshakeMs },
      onCommand: async (cmd: HostCommand) => {
        lastActive = (opts.now ?? Date.now)();
        if (cmd.type === "stop" && cmd.ifIdle === true) {
          // The core ends a session that is idle (past its idle-session cap, or a quit that keeps tasks). Decided here, as this
          // command is handled, from the mode's own state: a message, question or background task the core had not seen yet
          // keeps the session, and the command is then a no-op (it is logged and acked like any other).
          const h = await modeReady;
          if (h && (h.idleForRelease ? h.idleForRelease() : !h.isBusy())) await requestStop();
          return;
        }
        if (cmd.type === "stop") {
          // Not awaited when it is a lingering agent's own process only: the command queue must stay free for the user's Stop.
          if (cmd.leaderOnly === true) void requestStop({ leaderOnly: true });
          else await requestStop();
          return;
        }
        const h = await modeReady;
        await h?.command(cmd);
      },
      onCommandError: (cmd, e) => {
        try {
          safeLog.append({ k: "err", line: `[host] command ${cmd.type} failed: ${errText(e)}`, ...(typeof cmd.msg === "string" ? { msg: cmd.msg } : {}) });
        } catch {
          /* fatal() has run */
        }
      },
      onRequest: async (op, args) => {
        const h = await modeReady;
        if (h && !h.request) throw new ExtOpError("unsupported", `a host in ${launch.mode} mode answers no requests`);
        if (!h?.request || finished || stopPromise !== null) throw new ExtOpError("no-session", "the session is ending");
        return await h.request(op, args);
      },
      onConnectionChange: (connected) => {
        for (const cb of connectionListeners) cb(connected);
      },
      onDrop: (reason, authed) => {
        // Detached hosts run with stderr ignored (`launchHost`); this aids foreground and test runs.
        // Production diagnostics arrive via the client's `console.warn` and terminal error frame.
        if (authed && reason !== "server-closing") {
          process.stderr.write(`[host ${id}] dropping connection (${reason})\n`);
        }
      },
    });
    const state: HostState = {
      v: 1,
      id,
      key: launch.key,
      mode: launch.mode,
      endpoint: endpointToString(server.endpoint),
      taskId: launch.taskId,
      runId: launch.runId,
      host: own,
      agent: null,
      driver: launch.driver,
    };
    writeStateAtomic(paths.state, state);
    // The agent's identity goes into the state file as soon as `launched` is written.
    log.onAppend((rec) => {
      if (rec.k === "launched") {
        // A core that deleted `<id>.json` (a forced end of a host it could not check) is waiting for this host to see that and leave:
        // writing the file again would hide it, and the host would then stay for good.
        if (stateFileGone(paths.state, opts.lstat)) return;
        try {
          writeStateAtomic(paths.state, { ...state, agent: rec.agent });
        } catch (e) {
          process.stderr.write(`[host ${id}] could not update the state file: ${errText(e)}\n`);
        }
      }
    });

    // -- a launch the core cancelled while this host was starting ------------------------------------------
    // The core writes `<id>.cancel` and then looks for `<id>.json`; this host wrote `.json` and now looks for the marker, so
    // a Stop or delete that came before the agent started is seen by one side or the other (`stopHost`). The agent is never
    // started for a cancelled launch.
    if (cancelMarkerPresent(paths.cancel)) {
      try {
        unlinkSync(paths.cancel);
      } catch {
        /* gone */
      }
      return await failAndFinish("the launch was cancelled before the agent started");
    }

    // -- the first prompt is a command too ----------------------------------------------------------
    if (launch.first) {
      server.markSeen(launch.first.msg);
      safeLog.append({ k: "cmd", id: launch.first.msg, type: "prompt", msg: launch.first.msg });
    }

    // -- the agent ------------------------------------------------------------------------------------
    const srv = server;
    const running = await factory({
      launch,
      log: safeLog,
      config,
      connected: () => srv.connected(),
      onConnectionChange: (cb) => {
        connectionListeners.push(cb);
      },
    });
    settleMode(running);
    void running.done.then(finish, (e) => {
      fatal(e);
    });

    // -- rule 5: the state file, idle ------------------------------------------------------------------
    const checkState = (): void => {
      if (finished) return;
      if (stateFileGone(paths.state, opts.lstat)) {
        void requestStop();
        return;
      }
      stateTimer = setTimeout(checkState, config.stateCheckMs);
    };
    stateTimer = setTimeout(checkState, config.stateCheckMs);

    if (launch.idleMs !== null) {
      const idleMs = launch.idleMs;
      const tick = (): void => {
        if (finished) return;
        const now = (opts.now ?? Date.now)();
        if (running.isBusy()) lastActive = now;
        if (now - lastActive >= idleMs) {
          void requestStop();
          return;
        }
        idleTimer = setTimeout(tick, config.idlePollMs);
      };
      idleTimer = setTimeout(tick, config.idlePollMs);
    }
    return { id, endpoint: endpointToString(server.endpoint), requestStop, reportError, done };
  } catch (e) {
    try {
      await server?.close(0);
    } catch {
      /* closing */
    }
    return await failAndFinish(`could not start the host: ${errText(e)}`);
  }
}

/** The command-line form: `--data-dir <dir> --id <host id>`. The id in the command line is what
 *  lets the registry find a host that has no state file yet (plan §3.2). */
export function parseHostArgv(argv: string[]): { dataDir: string; id: string } | string {
  let dataDir: string | undefined;
  let id: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--data-dir") dataDir = argv[(i += 1)];
    else if (argv[i] === "--id") id = argv[(i += 1)];
  }
  if (!dataDir) return "missing --data-dir";
  if (!isHostId(id)) return "missing or invalid --id";
  return { dataDir, id };
}

/** The process events `installCrashHandlers` listens to (`process`, or an emitter in a test). */
export interface CrashEvents {
  on(event: "uncaughtException" | "unhandledRejection", listener: (e: unknown) => void): unknown;
}

/**
 * An exception nobody caught, or a promise nobody handled, must not leave an agent running with a host
 * that has stopped recording: it is written to the log as an `err` record and the agent is stopped.
 * Before the host has started there is nothing to stop and the process exits with 1.
 */
export function installCrashHandlers(events: CrashEvents, current: () => RunningHost | null, exit: (code: number) => void = process.exit): void {
  const handle = (e: unknown): void => {
    const host = current();
    if (!host) {
      process.stderr.write(`agent host: ${errText(e)}\n`);
      exit(1);
      return;
    }
    void host.reportError(e);
  };
  events.on("uncaughtException", handle);
  events.on("unhandledRejection", handle);
}

/** Run a host as this process: parse the arguments, start, end the agent on SIGTERM. Returns the exit code. */
export async function hostMain(argv: string[]): Promise<number> {
  // `usage`: a one-shot subcommand of the host binary (answers on stdout, starts no host).
  if (argv[0] === "usage") {
    // The core disclaimed this process by its own switch already: `claude` inherits that, and is not disclaimed again.
    setDisclaimSwitch(false);
    return await (await import("./claude-usage.ts")).runClaudeUsage(argv.slice(1));
  }
  // `ext-session`: a child that answers the extensions manager for an account with no live task session, over stdin and stdout.
  if (argv[0] === "ext-session") {
    setDisclaimSwitch(false); // as for `usage`
    return await (await import("./claude-ext-session.ts")).runClaudeExtSession();
  }
  const args = parseHostArgv(argv);
  if (typeof args === "string") {
    process.stderr.write(`agent host: ${args}\n`);
    return 2;
  }
  let running: RunningHost | null = null;
  installCrashHandlers(process, () => running);
  let host: RunningHost;
  try {
    host = await startHost(args);
    running = host;
  } catch (e) {
    process.stderr.write(`agent host: ${errText(e)}\n`);
    return 1;
  }
  const onSignal = (): void => {
    void host.requestStop();
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  return await host.done;
}

if (import.meta.main) {
  process.exit(await hostMain(process.argv.slice(2)));
}
