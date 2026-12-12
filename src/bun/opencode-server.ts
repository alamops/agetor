import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { registerLogSecret } from "./core-log.ts";
import path from "node:path";
import { dataDir } from "./db-path.ts";
import { SCRUBBED_ENV_KEYS, childEnv, coreSpawn, coreSpawnSync } from "./core-spawn.ts";
import { openReadNoFollow } from "./no-follow.ts";
import { forEachLogFromAsync } from "./host/client.ts";
import { launchHost } from "./host/launcher.ts";
import { endLegacyOpencodeServer } from "./legacy-tmux/index.ts";
import { hostPaths } from "./host/paths.ts";
import { isHostId, type HostRecord, type HostState as AgentHostState } from "./host/protocol.ts";
import { cleanupHostFiles, endHostLeftovers, hostLiveness, listHosts, readHostState, stopHost } from "./host/registry.ts";
import {
  OPENCODE_MAX_RESPONSE_BYTES,
  OpencodeHttpError,
  createOpencodeClient,
  isLoopbackOpencodeUrl,
  opencodeAuthHeader,
  readCappedText,
  redactSecrets,
} from "./opencode-http.ts";
import { escapeFreeText } from "../shared/terminal-text.ts";

/**
 * Agetor-owned `opencode serve` manager (docs/plans/opencode-server-driver.md §2, D2, D6, D8, D13, invariants
 * I2/I3/I4/I7; docs/plans/agent-host-claude-sdk.md T53, §3.1, §3.2, F24).
 *
 * One OpenCode v2 server per harness, run by an agent host in `server` mode (`host/pipe-mode.ts`), started
 * through `launchHost` and stopped through `stopHost`, so it outlives this core: a crashed or restarted core
 * finds it again by the host id in its state file and adopts it at boot. Started on demand with a single
 * start in flight per harness, probed with an authenticated `GET /api/info`, stopped by the idle sweep (30
 * minutes with no running turn and no open card — `isBusy` is the only gate) or on a real quit when idle. This
 * is the only place an OpenCode server is started or stopped.
 *
 * Secrets. The password is 32 random bytes generated here and handed to the server as `OPENCODE_PASSWORD`, so
 * `serve` never prints one. It must not show up in any process's argv. It travels in the `.launch` file of the
 * host (0600, created exclusively, read and deleted by the host at once), is the host's `acp.redact` entry (so
 * an echo of it in the server's output never reaches the host log), and lives in the server's environment, the
 * 0600 state file here and the Authorization header — never a log, an argv, a URL or an error message.
 *
 * Signals. A state file is data an agent could have planted, so no pid read from it (or reported by the server
 * about itself) is ever signalled. A server host is stopped with `stopHost`, which asks it over its own socket
 * (the key is in the host's 0600 state, not ours) and signals nothing. The one pid this module ever signals is
 * the live child of the `direct` test host below, which this process spawned.
 *
 * Removal needs positive proof. Adoption and `ensure` delete a server's state only when it is provably gone:
 * the host is dead by the registry's table (plan §3.2: connects, or process id + start time + command line),
 * the direct child is dead, the connection was refused, or the server rejected our password. A probe that
 * merely times out, or a host the registry cannot tell from alive ("unknown"), leaves a live (maybe busy)
 * server and its state alone (I3): a timeout is never proof of death.
 *
 * State from an older Agetor. A state file whose `tmuxSession` names this harness's session (a server an
 * earlier build started in a terminal session) is still read and used: the server is probed, adopted and handed out like
 * any other. This module never signals it and never starts one; ending that session is the legacy follower's
 * job (T54). A state file whose `tmuxSession` is any other name, or whose `hostId` is not a host id, is planted.
 * The mode-bit check (nothing readable by others) is skipped on Windows, which reports 0666 for every file
 * (F24); the owner check stays where the platform has owners.
 *
 * Test seam (D13): `AGETOR_OPENCODE_SERVER_HOST=direct` hosts the server as a `coreSpawn` child of this core
 * instead of an agent host (stdout and stderr to a private log file). It exists for unit and e2e tests that
 * must not start host processes; it is not a user setting and nothing in a release flow sets it. It is honored
 * ONLY when `NODE_ENV === "test"` (every `bun test` run) or the e2e backend says so with
 * `AGETOR_E2E_OPENCODE_DIRECT_HOST=1` (the e2e backend does not run under `NODE_ENV=test`); in any other
 * process the variable is ignored, so a stray value in a packaged build's environment cannot move the server
 * out of its host (and a state file with neither a host nor a `tmuxSession` stays "planted"). An env gate is
 * enough here because setting the core's own environment already takes control of the process that launches
 * agetor, and that grants more than this seam does. What the gate must not do is let an agent that can only
 * write files turn a planted state file into an adoption or a signal, so even with the seam on, such a file is
 * trusted only when its `hostPid` is a live child THIS process spawned (`directProcs`): any other is not
 * adopted and its pid is never signalled, and adoption keeps the file while that pid is alive (it may be an
 * earlier core's server, and the file holds the only copy of its password) and removes it, only through the
 * guarded remove, once the pid is dead.
 *
 * Bounded external calls. Every call to the host registry is bounded by its own timeouts and a timeout is a
 * failed call: "unknown" for a host check, nothing stopped for a stop. It is never proof a server died (I3).
 *
 * The server directory. It holds the password, so it is re-verified right before every write, every log read
 * and every unlink batch, the stop paths included (`verifyServerDir` lists the checks: a plain directory owned
 * by us whose device and inode, and its parent's, are the ones this process first saw), and an operation on a
 * directory that no longer checks out is refused rather than redirected into a swapped-in target (fail
 * closed). The check and the syscall after it are separate steps, so a swap that lands in between is not
 * caught (a check-then-use race); the no-follow open of the final component and the 0600/owner checks on what
 * is read limit what such a swap can do.
 */

/** Idle window before the sweep may stop a server (D6). */
export const OPENCODE_SERVER_IDLE_MS = 30 * 60_000;

/** Budget for launch → listening line → authenticated info (plan §4 T3). */
const DEFAULT_START_BUDGET_MS = 15_000;
/** How long a successful health check is trusted before the next one. */
const DEFAULT_HEALTH_CACHE_MS = 5_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 2_000;
const POLL_MS = 100;
/** Every Nth poll also asks the host whether the server died. */
const LIVENESS_EVERY_POLLS = 10;
/** How long `stop` waits for the server to go away before escalating. */
const DEFAULT_STOP_GRACE_MS = 2_000;
let stopGraceMs = DEFAULT_STOP_GRACE_MS;
/** Bound on the restart gate's `GET /api/session/active` (C4). */
const DEFAULT_RESTART_GATE_TIMEOUT_MS = 2_000;
let restartGateTimeoutMs = DEFAULT_RESTART_GATE_TIMEOUT_MS;
/** Cap on the health probe's response body (the client's cap). */
let probeMaxBytes = OPENCODE_MAX_RESPONSE_BYTES;
const LOG_READ_BYTES = 64 * 1024;
const STATE_MAX_BYTES = 16 * 1024;
const TAIL_LINES = 12;

let idleMs = OPENCODE_SERVER_IDLE_MS;
let startBudgetMs = DEFAULT_START_BUDGET_MS;
let healthCacheMs = DEFAULT_HEALTH_CACHE_MS;
let healthTimeoutMs = DEFAULT_HEALTH_TIMEOUT_MS;
let serverDirOverride: string | null = null;
/** Overall budget for boot adoption: a server still undecided at the end is
 *  kept (as unhealthy), never killed. */
const DEFAULT_ADOPT_BUDGET_MS = 5_000;
let adoptBudgetMs = DEFAULT_ADOPT_BUDGET_MS;
/** How long a quit waits, in all, for a direct-host server's process to exit. */
const DEFAULT_SYNC_STOP_WAIT_MS = 1_000;
/** Bound on each synchronous `ps` call on a quit. */
const DEFAULT_SYNC_PS_TIMEOUT_MS = 2_000;
let syncPsTimeoutMs = DEFAULT_SYNC_PS_TIMEOUT_MS;
let psBin = "/bin/ps";
let syncStopWaitMs = DEFAULT_SYNC_STOP_WAIT_MS;
const SYNC_STOP_POLL_MS = 20;
/** `stopHost`: how long to wait for the host's `ack` of `stop`, and then for the host to exit. A host that does
 *  not answer is "unknown": the server is kept, never signalled (I3). */
const DEFAULT_STOP_ANSWER_MS = 10_000;
const DEFAULT_STOP_EXIT_MS = 15_000;
let stopAnswerMs = DEFAULT_STOP_ANSWER_MS;
let stopExitMs = DEFAULT_STOP_EXIT_MS;
/** The platform the mode-bit check of a state file looks at (a test passes "win32"). */
let platformOverride: NodeJS.Platform | null = null;
const platform = (): NodeJS.Platform => platformOverride ?? process.platform;
let fetchImpl: typeof fetch | null = null;

export interface OpencodeServerHandle {
  harnessId: string;
  /** `http://127.0.0.1:<port>`, from the server's own listening line. */
  url: string;
  password: string;
  /** The legacy session name of a server an earlier build started (never signalled, never started again); null otherwise. */
  tmuxSession: string | null;
  /** The agent host running the server; absent for the `direct` test host and for a server from an earlier Agetor. */
  hostId?: string;
  startedAt: number;
  version?: string;
  /** Set on the handle `ensure` returns when the running server was started
   *  with a different bin/env/cwd than the spec asks for but is busy, so it
   *  was kept: the caller may post a status line. */
  stale?: boolean;
}

export interface OpencodeServerSpec {
  harnessId: string;
  bin: string;
  /** `harnessEnv(harness)`: plain values, not a `process.env` copy. */
  env: Record<string, string>;
  /** The harness home, or `$HOME`. */
  cwd: string;
  /** Whether a turn or an open card is using this harness's server right now.
   *  Consulted only when the running server's launch fingerprint differs from
   *  this spec: idle → restart on the new settings, busy → keep it and return
   *  a `stale` handle. Default: not busy. */
  isBusy?: () => boolean;
}

/** Where a server runs: an agent host, a test child of this core, or a legacy session of an earlier build. */
type ServerKind = "host" | "direct" | "legacy";

interface ServerRecord {
  kind: ServerKind;
  handle: OpencodeServerHandle;
  /** Pid of the child this core spawned (`direct` host only). */
  hostPid?: number;
  fingerprint?: string;
  lastActivity: number;
  healthyAt: number;
}

interface StateFile {
  harnessId: string;
  url: string;
  password: string;
  /** A server of an earlier build: its legacy session's name. Null for a host or direct server. */
  tmuxSession: string | null;
  /** True for a server on an agent host. Written before the host exists, so a core that dies between the launch
   *  and the write of `hostId` leaves a file the next boot reads (and cleans up) instead of one it takes for planted. */
  viaHost?: boolean;
  /** The agent host that runs the server. Set right after the host is launched, so a start that never became healthy still names it. */
  hostId?: string;
  startedAt: number;
  version?: string;
  hostPid?: number;
  fingerprint?: string;
}

/** What `terminate` may stop. */
interface TerminateTarget {
  harnessId: string;
  /** Absent for a start that never learned its host id: the harness's server hosts are looked up instead. */
  hostId?: string;
  /** A server an earlier build started (legacy session): ended by `endLegacyOpencodeServer`, never signalled here. */
  legacy?: boolean;
  hostPid?: number;
  /** The `direct` test host. */
  direct?: boolean;
}

/** Ends a server an earlier build started (legacy session; a test stands in for the process table). */
let legacyEnder: typeof endLegacyOpencodeServer = endLegacyOpencodeServer;

const servers = new Map<string, ServerRecord>();
const starting = new Map<string, Promise<OpencodeServerHandle>>();
const stopping = new Map<string, Promise<boolean>>();
/** Live `direct`-host children this process spawned, by pid: the only pids that may ever be signalled. */
const directProcs = new Map<number, ReturnType<typeof coreSpawn>>();
/** Every judgement of the last boot adoption, settled (a test barrier: a
 *  verdict may land after the adoption budget returned). */
let lastAdoption: Promise<unknown> = Promise.resolve();

/* ────────────────────────────────────────────────────────────────────────── *
 * Paths and names
 * ────────────────────────────────────────────────────────────────────────── */

/** `[A-Za-z0-9_-]` only, so the id is safe in a filename. An id that needed
 *  rewriting gets a hash suffix so two different ids never share a file. */
function safeId(harnessId: string): string {
  if (/^[A-Za-z0-9_-]{1,64}$/.test(harnessId)) return harnessId;
  const hash = createHash("sha256").update(harnessId).digest("hex").slice(0, 8);
  const cleaned = harnessId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 48) || "h";
  return `${cleaned}-${hash}`;
}

function serverDir(): string {
  return serverDirOverride ?? path.join(dataDir, "opencode-servers");
}
const statePath = (id: string): string => path.join(serverDir(), `${safeId(id)}.json`);
/** The private log of a `direct` test server. A host server's output is in its host's log. */
const logPath = (id: string): string => path.join(serverDir(), `${safeId(id)}.log`);
/** What a tmux-era launch left beside the state file; only ever removed now. */
const envPath = (id: string): string => path.join(serverDir(), `${safeId(id)}.env`);
/** The tag of this instance's server directory. Two cores that share a data folder name see each other's
 *  hosts in `<dataDir>/hosts`; the tag keeps each one to the servers it started. */
const dirTag = (): string => createHash("sha256").update(path.resolve(serverDir())).digest("hex").slice(0, 8);
/**
 * The legacy session name an earlier build gave the server (`agetor-ocsrv-<tag>-<id>`). Only a state file's
 * `tmuxSession` is compared with it, to tell a server of this instance from a planted file; nothing here
 * starts, asks or signals that session.
 */
const sessionNameFor = (id: string): string => `agetor-ocsrv-${dirTag()}-${safeId(id)}`;

/** The `driver` an OpenCode server host is launched with (frozen in its `<id>.json`, no secrets). */
function driverOf(harnessId: string): { v: 1; kind: "opencode-server"; harnessId: string; dir: string } {
  return { v: 1, kind: "opencode-server", harnessId, dir: dirTag() };
}

/** Is this host's state the one of an OpenCode server of this instance (for `harnessId`, or any when omitted)? */
function isOurServerHost(state: AgentHostState, harnessId?: string): boolean {
  if (state.mode !== "server") return false;
  const d = state.driver as { kind?: unknown; harnessId?: unknown; dir?: unknown } | null;
  if (typeof d !== "object" || d === null || d.kind !== "opencode-server" || d.dir !== dirTag()) return false;
  return harnessId === undefined || d.harnessId === harnessId;
}

/** Whether a host's state belongs to an OpenCode server of ANY instance: the registry's boot pass leaves these to this module. */
export function isOpencodeServerHostState(state: AgentHostState): boolean {
  if (state.mode !== "server") return false;
  const d = state.driver as { kind?: unknown } | null;
  return typeof d === "object" && d !== null && d.kind === "opencode-server";
}

interface FileId {
  dev: number;
  ino: number;
}
/** The server dir's (and its parent's) device and inode, by resolved path, as
 *  this process first saw them. */
const dirPins = new Map<string, { dir: FileId; parent: FileId }>();
const fileId = (st: { dev: number; ino: number }): FileId => ({ dev: st.dev, ino: st.ino });
const sameFile = (a: FileId, b: FileId): boolean => a.dev === b.dev && a.ino === b.ino;

/** Check that the server dir still is the one this process made or first
 *  validated:
 *  - the path itself is a plain directory (lstat: not a symlink) owned by us;
 *  - its realpath is its parent's realpath plus its own name;
 *  - its device and inode, and those of its parent directory (stat, so a
 *    legitimately symlinked ancestor such as `/tmp` still resolves), are the
 *    ones pinned the first time this process validated it. The first check
 *    pins them. A swap of the directory or of any ancestor (for a symlink to a
 *    copy, say) changes one of the two, so it fails from then on.
 *  Throws when any of that is not so. It is a check only: the syscall that
 *  follows it is a separate step, and a swap landing between the two is not
 *  caught (a check-then-use race). The only side effect is the first pin. */
function verifyServerDir(): string {
  const dir = path.resolve(serverDir());
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error("opencode server directory is not a plain directory");
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
    throw new Error("opencode server directory is not owned by the current user");
  }
  const expected = path.join(realpathSync(path.dirname(dir)), path.basename(dir));
  if (realpathSync(dir) !== expected) throw new Error("opencode server directory resolves somewhere else");
  const parent = fileId(statSync(path.dirname(dir)));
  const pin = dirPins.get(dir);
  if (!pin) dirPins.set(dir, { dir: fileId(st), parent });
  else if (!sameFile(pin.dir, fileId(st)) || !sameFile(pin.parent, parent)) {
    throw new Error("opencode server directory was replaced since it was first checked");
  }
  return dir;
}

/** Create (or re-check) the 0700 server dir. A symlink, a non-directory or a
 *  directory owned by someone else is refused: it would hold the password. A
 *  directory this call creates itself (it was removed) is pinned afresh, but
 *  only under the same parent the earlier pin names. */
function ensureServerDir(): string {
  const dir = path.resolve(serverDir());
  mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  let created = false;
  try {
    mkdirSync(dir, { mode: 0o700 }); // not recursive: EEXIST tells "made here" from "already there"
    created = true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  const pin = dirPins.get(dir);
  if (created && pin) {
    if (!sameFile(pin.parent, fileId(statSync(path.dirname(dir))))) {
      throw new Error("opencode server directory was replaced since it was first checked");
    }
    dirPins.delete(dir); // verifyServerDir pins the new directory
  }
  verifyServerDir();
  const st = lstatSync(dir);
  if ((st.mode & 0o077) !== 0) chmodSync(dir, 0o700);
  return dir;
}

function dirIntact(): boolean {
  try {
    verifyServerDir();
    return true;
  } catch {
    return false;
  }
}

function removeFile(p: string): void {
  try {
    unlinkSync(p);
  } catch {
    /* absent */
  }
}

/** Unlink `paths` as one batch, after re-verifying the server dir. A dir that
 *  no longer checks out gets nothing unlinked (false). Never throws. */
function removeGuarded(...paths: string[]): boolean {
  if (!dirIntact()) {
    console.warn("[opencode-server] the server directory changed; refusing to remove files from it");
    return false;
  }
  for (const p of paths) removeFile(p);
  return true;
}

function removeFiles(id: string, opts: { log: boolean }): boolean {
  return removeGuarded(statePath(id), envPath(id), ...(opts.log ? [logPath(id)] : []));
}

/** Write `data` to `target` as a new 0600 file, atomically (tmp + rename). The
 *  server dir is re-verified first; a dir that changed throws. */
function writePrivateFile(target: string, data: string): void {
  verifyServerDir();
  const tmp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, data);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, target);
  } catch (e) {
    removeFile(tmp);
    throw e;
  }
}

/** A fresh 0600 log, opened for writing without following a symlink. */
function createPrivateLog(id: string): number {
  verifyServerDir();
  removeFile(logPath(id));
  return openSync(logPath(id), constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
}

/* ────────────────────────────────────────────────────────────────────────── *
 * Launch fingerprint
 * ────────────────────────────────────────────────────────────────────────── */

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function specEnvEntries(spec: OpencodeServerSpec): Array<[string, string]> {
  return Object.entries(spec.env)
    .filter(([k, v]) => typeof v === "string" && ENV_KEY_RE.test(k) && !SCRUBBED_ENV_KEYS.includes(k))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** sha256 of what a launch is made of (bin, cwd, the harness env). Only the
 *  digest is stored; the env values themselves are not. */
function fingerprintOf(spec: OpencodeServerSpec): string {
  return createHash("sha256").update(JSON.stringify([spec.bin, spec.cwd, specEnvEntries(spec)])).digest("hex");
}

/* ────────────────────────────────────────────────────────────────────────── *
 * State file (read back no-follow; anything off is treated as absent)
 * ────────────────────────────────────────────────────────────────────────── */

/** The `direct` test host: asked for AND allowed (see the file header). */
function hostIsDirect(): boolean {
  if (process.env.AGETOR_OPENCODE_SERVER_HOST !== "direct") return false;
  return process.env.NODE_ENV === "test" || process.env.AGETOR_E2E_OPENCODE_DIRECT_HOST === "1";
}

function posInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined;
}

/** Whether a state file of this mode may be read: nothing readable by others, except on Windows, which reports 0666
 *  for every file (F24), where the check can only fail. `platform` is a test seam. */
export function stateFileModeOk(mode: number, onPlatform: NodeJS.Platform = platform()): boolean {
  return onPlatform === "win32" || (mode & 0o077) === 0;
}

const kindOfState = (s: StateFile): ServerKind => (s.tmuxSession !== null ? "legacy" : s.viaHost === true ? "host" : "direct");

/** The state at `file`, or null when it is absent, a symlink, not a regular
 *  file, not ours, broader than 0600, oversized or malformed. A rejected file
 *  is deleted by the caller. */
function readStateFile(file: string): StateFile | null {
  // A directory that was swapped for a link is not read from either.
  if (!dirIntact()) return null;
  let fd: number;
  try {
    fd = openReadNoFollow(file, { maxBytes: STATE_MAX_BYTES });
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return null;
    if (!stateFileModeOk(st.mode)) return null;
    const parsed: unknown = JSON.parse(readFileSync(fd, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return null;
    const o = parsed as Record<string, unknown>;
    if (typeof o.harnessId !== "string" || o.harnessId === "") return null;
    if (typeof o.password !== "string" || o.password === "") return null;
    if (typeof o.url !== "string") return null;
    if (o.url !== "" && !isLoopbackOpencodeUrl(o.url)) return null;
    if (typeof o.startedAt !== "number" || !Number.isFinite(o.startedAt)) return null;
    let tmuxSession: string | null = null;
    let hostId: string | undefined;
    let viaHost = false;
    if (typeof o.tmuxSession === "string") {
      // A server an earlier build started (legacy session): accepted when the session is this harness's own name.
      if (o.tmuxSession !== sessionNameFor(o.harnessId)) return null;
      if (o.viaHost === true || o.hostId !== undefined) return null;
      tmuxSession = o.tmuxSession;
    } else if (o.tmuxSession === null || o.tmuxSession === undefined) {
      if (o.viaHost === true) {
        viaHost = true;
        if (o.hostId !== undefined && o.hostId !== null) {
          if (typeof o.hostId !== "string" || !isHostId(o.hostId)) return null;
          hostId = o.hostId;
        }
        // A server that answered was recorded with its host; a url with no host is not something this module wrote.
        if (o.url !== "" && hostId === undefined) return null;
      } else if (!hostIsDirect()) {
        // A null session and no host means the direct test host; any other build writes a host id or a
        // `tmuxSession` name, so this in a release flow is a planted file.
        return null;
      }
    } else {
      return null;
    }
    registerLogSecret(o.password);
    return {
      harnessId: o.harnessId,
      url: o.url,
      password: o.password,
      tmuxSession,
      ...(viaHost ? { viaHost: true } : {}),
      hostId,
      startedAt: o.startedAt,
      version: typeof o.version === "string" ? o.version : undefined,
      hostPid: posInt(o.hostPid),
      fingerprint: typeof o.fingerprint === "string" && /^[0-9a-f]{64}$/.test(o.fingerprint) ? o.fingerprint : undefined,
    };
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

function writeState(rec: ServerRecord): void {
  const h = rec.handle;
  const state: StateFile = {
    harnessId: h.harnessId,
    url: h.url,
    password: h.password,
    tmuxSession: h.tmuxSession,
    ...(rec.kind === "host" ? { viaHost: true } : {}),
    ...(h.hostId ? { hostId: h.hostId } : {}),
    startedAt: h.startedAt,
    version: h.version,
    hostPid: rec.hostPid,
    fingerprint: rec.fingerprint,
  };
  writePrivateFile(statePath(h.harnessId), JSON.stringify(state));
}

/* ────────────────────────────────────────────────────────────────────────── *
 * Health
 * ────────────────────────────────────────────────────────────────────────── */

interface ProbeResult {
  ok: boolean;
  /** HTTP status when the server answered. */
  status?: number;
  timedOut?: boolean;
  /** The connection was refused: nothing listens there. The only transport
   *  error that proves the server is gone (a reset or a closed keep-alive
   *  socket says nothing about a busy server). */
  refused?: boolean;
  version?: string;
}

async function probe(url: string, password: string, timeoutMs: number): Promise<ProbeResult> {
  // The password only ever goes to a loopback origin.
  if (!isLoopbackOpencodeUrl(url)) return { ok: false };
  try {
    const res = await (fetchImpl ?? fetch)(`${url}/api/info`, {
      headers: { Authorization: opencodeAuthHeader(password), Accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, status: res.status };
    }
    let version: string | undefined;
    let text = "";
    try {
      // The same capped reader as the client: a body past the cap is not a
      // healthy answer, and the core never buffers an unbounded one.
      text = await readCappedText("info", res, probeMaxBytes);
    } catch (e) {
      if (e instanceof OpencodeHttpError) return { ok: false, status: 200 };
      /* a body that failed mid-read: the authenticated 200 still stands */
    }
    try {
      const body = JSON.parse(text) as { version?: unknown };
      if (typeof body?.version === "string") version = body.version;
    } catch {
      /* a 200 with an odd body still proves the authenticated server */
    }
    return { ok: true, status: 200, version };
  } catch (e) {
    const err = e as { name?: string; code?: string };
    return {
      ok: false,
      timedOut: err.name === "TimeoutError" || err.name === "AbortError",
      refused: err.code === "ConnectionRefused" || err.code === "ECONNREFUSED",
    };
  }
}

/** Authenticated `GET /api/info` against `h`. */
async function checkOpencodeServerHealth(h: OpencodeServerHandle, timeoutMs: number = healthTimeoutMs): Promise<boolean> {
  return (await probe(h.url, h.password, timeoutMs)).ok;
}

/* ────────────────────────────────────────────────────────────────────────── *
 * Hosts, pid authority and stopping
 * ────────────────────────────────────────────────────────────────────────── */

type HostState = "alive" | "gone" | "unknown";

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** A live `direct`-host child this process spawned (and not this process). */
function isOwnDirectChild(pid: number | undefined): boolean {
  if (pid === undefined || pid === process.pid) return false;
  const child = directProcs.get(pid);
  return child !== undefined && child.exitCode === null;
}

function isAlive(pid: number): boolean {
  const child = directProcs.get(pid);
  return child ? child.exitCode === null : pidAlive(pid);
}

/**
 * Is the server's host there? "gone" only when the registry says dead (plan §3.2: no connection, and the
 * process is gone or is another one). "unknown" covers a host that does not answer but whose process matches,
 * a failed lookup, and a launch that is still starting: none of them is proof of anything (I3). A server of
 * an earlier Agetor has no host to ask; the probe alone decides for it.
 */
async function hostState(t: TerminateTarget): Promise<HostState> {
  if (t.hostId) {
    try {
      const live = await hostLiveness(dataDir, t.hostId);
      return live.kind === "alive" ? "alive" : live.kind === "dead" ? "gone" : "unknown";
    } catch {
      return "unknown";
    }
  }
  if (!t.direct || t.hostPid === undefined) return "unknown";
  return isAlive(t.hostPid) ? "alive" : "gone";
}

/** The ids of the server hosts of this instance that run `harnessId`'s server (a start that crashed before it saved its host id left one). */
async function findServerHosts(harnessId: string): Promise<string[]> {
  const found: string[] = [];
  try {
    for (const h of await listHosts(dataDir)) {
      if (!h.hasState) continue;
      const st = readHostState(dataDir, h.id);
      if (st.kind === "ok" && isOurServerHost(st.state, harnessId)) found.push(h.id);
    }
  } catch {
    /* an unreadable hosts folder names nothing to stop */
  }
  return found;
}

/**
 * Stop one server host through the registry: `stop` over its own socket, then wait for it to leave. Nothing is
 * signalled from here, and a host that does not answer is not proof of anything: false, and the caller keeps
 * the server's state. A host that is not an OpenCode server of this harness (a planted state file naming
 * another host) is left alone and counts as stopped, so the planted file can go.
 */
async function stopServerHost(hostId: string, harnessId: string): Promise<boolean> {
  const st = readHostState(dataDir, hostId);
  if (st.kind === "ok" && !isOurServerHost(st.state, harnessId)) return true;
  const res = await stopHost(dataDir, hostId, { answerWaitMs: stopAnswerMs, exitWaitMs: stopExitMs });
  if (res.kind !== "stopped" && res.kind !== "not-running") return false;
  if (res.kind === "not-running") {
    // The host is gone. A server it left behind (the host was killed) is ended by the registry's verified path
    // (process id, start time and command line must match); one that cannot be verified is not confirmed gone.
    const left = await endHostLeftovers(dataDir, hostId, { unverifiedWaitMs: 0 });
    if (left.kind === "still-there" || left.kind === "refused") return false;
  }
  // The host has left: its log, state and socket hold nothing a run still needs (P18).
  await cleanupHostFiles(dataDir, hostId, { allRunsSettled: true }).catch(() => {});
  return true;
}

function signal(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(pid, sig);
  } catch {
    /* gone */
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitUntil(cond: () => Promise<boolean>, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  for (;;) {
    if (await cond()) return true;
    if (Date.now() >= until) return false;
    await sleep(POLL_MS);
  }
}

/** Stop the server: its host through `stopHost` (the host ends the server SIGINT first, then SIGTERM, then SIGKILL, see
 *  `host/pipe-mode.ts`, after checking the process's identity), or the child this core spawned (`direct`). A server an earlier Agetor started in
 *  tmux is ended by the legacy follower (`endLegacyOpencodeServer`: the process is found by the log it holds open
 *  and ended verified, never by name); only a caller that has judged it idle gets here, and a process it could not
 *  verify is left alone and does not count as stopped. Never throws.
 *
 *  Resolves true only when the stop is confirmed. A host that does not answer, or that has not left in time,
 *  is "unknown" and never a confirmation (I3), so the caller must keep the server's record and state (its
 *  password included) for a later stop or the next boot to judge. On the direct host with no child of ours to
 *  signal there is nothing this core may stop, which counts as done. */
async function terminate(t: TerminateTarget): Promise<boolean> {
  try {
    if (t.legacy) return (await legacyEnder({ harnessId: t.harnessId, logPath: logPath(t.harnessId) })) !== "left-alone";
    if (t.direct) {
      const child = t.hostPid === undefined ? undefined : directProcs.get(t.hostPid);
      const auth = !child || child.exitCode !== null || child.pid === process.pid ? [] : [child.pid];
      for (const pid of auth) signal(pid, "SIGTERM");
      const settled = (): Promise<boolean> => Promise.resolve(!auth.some(isAlive));
      if (await waitUntil(settled, stopGraceMs)) return true;
      for (const pid of auth) if (isAlive(pid)) signal(pid, "SIGTERM");
      if (await waitUntil(settled, stopGraceMs)) return true;
      for (const pid of auth) if (isAlive(pid)) signal(pid, "SIGKILL");
      return await waitUntil(settled, stopGraceMs);
    }
    if (t.hostId) return await stopServerHost(t.hostId, t.harnessId);
    let all = true;
    for (const id of await findServerHosts(t.harnessId)) if (!(await stopServerHost(id, t.harnessId))) all = false;
    return all;
  } catch {
    return false; // best-effort: stop never throws, and an error confirms nothing
  }
}

const targetOf = (rec: ServerRecord): TerminateTarget => ({
  harnessId: rec.handle.harnessId,
  hostId: rec.handle.hostId,
  legacy: rec.kind === "legacy",
  direct: rec.kind === "direct",
  hostPid: rec.hostPid,
});

/* ────────────────────────────────────────────────────────────────────────── *
 * Hosting (an agent host, or the `direct` test seam)
 * ────────────────────────────────────────────────────────────────────────── */

/** The server's whole environment, as plain values. A spec value wins over the
 *  `OPENCODE_DISABLE_AUTOUPDATE` default (like discovery); the password is
 *  always agetor's. */
function serverEnv(spec: OpencodeServerSpec, password: string): Record<string, string> {
  const env: Record<string, string> = { OPENCODE_DISABLE_AUTOUPDATE: "1" };
  for (const [k, v] of specEnvEntries(spec)) env[k] = v;
  if (env.PATH === undefined && process.env.PATH) env.PATH = process.env.PATH;
  env.OPENCODE_PASSWORD = password;
  return env;
}

/** The server's argv: nothing secret in it. */
const serverArgv = (spec: OpencodeServerSpec): string[] => [spec.bin, "serve", "--hostname", "127.0.0.1", "--port", "0"];

/**
 * Start the server on a `server` host. The password is in the agent's environment inside the 0600 `.launch`
 * file (which the host deletes as soon as it has read it) and in `acp.redact`, so no line of the server's
 * output can put it into the host log. Resolves once the agent is running, or failed to start, or 15 s passed.
 */
function launchInHost(spec: OpencodeServerSpec, password: string): ReturnType<typeof launchHost> {
  return launchHost({
    dataDir,
    mode: "server",
    taskId: null,
    runId: null,
    argv: serverArgv(spec),
    cwd: spec.cwd,
    env: childEnv(serverEnv(spec, password)),
    driver: driverOf(spec.harnessId),
    // The password, and the Basic credential an echo of the request would carry: neither reaches the host's log.
    acp: { autoReply: { kind: "none" }, redact: [password, Buffer.from(`opencode:${password}`).toString("base64")] },
    idleMs: null,
  });
}

function launchDirect(spec: OpencodeServerSpec, password: string, logFd: number): ReturnType<typeof coreSpawn> {
  const proc = coreSpawn(serverArgv(spec), {
    cwd: spec.cwd,
    stdin: "ignore",
    stdout: logFd,
    stderr: logFd,
    env: childEnv(serverEnv(spec, password)),
  });
  proc.unref();
  directProcs.set(proc.pid, proc);
  void proc.exited.then(() => directProcs.delete(proc.pid)).catch(() => {});
  return proc;
}

/* ────────────────────────────────────────────────────────────────────────── *
 * Log reading and redaction
 * ────────────────────────────────────────────────────────────────────────── */

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/** Text from the server's log, safe to show: the one shared redactor
 *  (`opencode-http.ts`). `password` may be unknown (empty). */
function redact(text: string, password?: string): string {
  return redactSecrets(text, password);
}

/** The head of the server's log, at most `LOG_READ_BYTES` (the listening line
 *  is the server's first output, so a log grown past the cap is never read
 *  whole). Throws when the server directory no longer checks out (S12): the
 *  no-follow open guards only the last path component, so a swapped directory
 *  would otherwise hand back an attacker's file. A missing or unreadable log
 *  reads as empty. */
function readLogHead(id: string): string {
  verifyServerDir();
  let fd: number;
  try {
    fd = openReadNoFollow(logPath(id));
  } catch {
    return "";
  }
  try {
    const buf = Buffer.alloc(LOG_READ_BYTES);
    const n = readSync(fd, buf, 0, LOG_READ_BYTES, 0);
    return buf.subarray(0, n).toString("utf8").replace(ANSI_RE, "");
  } catch {
    return "";
  } finally {
    closeSync(fd);
  }
}

/** The last lines of `text`, redacted and made safe to show. */
function tailOf(text: string, password: string): string {
  const lines = text
    .replace(ANSI_RE, "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  return lines
    .slice(-TAIL_LINES)
    .map((l) => escapeFreeText(redact(l, password)))
    .join("\n");
}

function logTail(id: string, password: string): string {
  try {
    return tailOf(readLogHead(id), password);
  } catch {
    return ""; // a directory that fails the check is not read, not even for an error message
  }
}

/** The output of a server host so far, read from its log. The host already replaced the password in every line. */
interface HostOutput {
  lastSeq: number;
  lines: string[];
  /** The agent left, or never started: the log says so. */
  ended: string | null;
}

async function pullHostOutput(hostId: string, out: HostOutput): Promise<void> {
  try {
    await forEachLogFromAsync(dataDir, hostId, out.lastSeq, (rec: HostRecord) => {
      out.lastSeq = rec.seq;
      if (rec.k === "out" || rec.k === "err") out.lines.push(rec.line);
      else if (rec.k === "exit") out.ended = "the server exited";
      else if (rec.k === "fail") out.ended = rec.message;
    });
  } catch {
    /* no log yet, or not readable yet: the next poll tries again */
  }
}

function parseListeningUrl(log: string): string | null {
  const m = /server listening on (https?:\/\/\S+)/.exec(log);
  if (!m) return null;
  try {
    const u = new URL(m[1]!);
    return isLoopbackOpencodeUrl(u.origin) ? u.origin : null;
  } catch {
    return null;
  }
}

/* ────────────────────────────────────────────────────────────────────────── *
 * Start
 * ────────────────────────────────────────────────────────────────────────── */

async function startServer(spec: OpencodeServerSpec, fingerprint: string): Promise<ServerRecord> {
  const id = spec.harnessId;
  ensureServerDir();
  const direct = hostIsDirect();
  // A leftover host or file from a crashed start must not collide. The direct test host has no host to look
  // for. A leftover whose stop is not confirmed keeps its files (its password) and fails this start: it may
  // still be running.
  if (!direct && !(await terminate({ harnessId: id }))) {
    throw new Error("OpenCode server failed to start: an earlier server host could not be confirmed stopped");
  }
  removeFiles(id, { log: true });

  const password = randomBytes(32).toString("base64url");
  registerLogSecret(password);
  const startedAt = Date.now();
  const rec: ServerRecord = {
    kind: direct ? "direct" : "host",
    handle: { harnessId: id, url: "", password, tmuxSession: null, startedAt },
    fingerprint,
    lastActivity: startedAt,
    healthyAt: 0,
  };
  // The state file exists BEFORE the server does, so a core that dies between
  // launch and the final write leaves something the next boot can clean up
  // (an empty url means "never became healthy").
  writeState(rec);

  // Every failure from here on goes through `fail`, so the launched host is
  // stopped. Its state file goes only once that stop is confirmed; a server
  // that may still run keeps it for the next ensure or boot to judge.
  const output: HostOutput = { lastSeq: 0, lines: [], ended: null };
  const fail = async (reason: string): Promise<never> => {
    const tail = rec.handle.hostId ? tailOf(output.lines.join("\n"), password) : logTail(id, password);
    const stopped = await terminate(targetOf(rec));
    removeGuarded(...(stopped ? [statePath(id)] : []), envPath(id));
    throw new Error(`OpenCode server failed to start: ${redact(reason, password)}${tail ? `\n${tail}` : ""}`);
  };

  let child: ReturnType<typeof coreSpawn> | undefined;
  if (direct) {
    const logFd = createPrivateLog(id);
    try {
      child = launchDirect(spec, password, logFd);
      rec.hostPid = child.pid;
    } catch (e) {
      return fail((e as Error).message);
    } finally {
      closeSync(logFd);
    }
  } else {
    let launched: Awaited<ReturnType<typeof launchInHost>>;
    try {
      launched = await launchInHost(spec, password);
    } catch (e) {
      return fail(`could not start the server host: ${(e as Error).message}`);
    }
    // The host id is saved at once: a core that dies from here on leaves a state file that names its host.
    rec.handle.hostId = launched.id;
    try {
      writeState(rec);
    } catch (e) {
      return fail((e as Error).message);
    }
    if (launched.outcome === "failed") return fail(launched.message);
  }

  const exited = (): boolean => child !== undefined && child.exitCode !== null;
  const deadline = Date.now() + startBudgetMs;
  /** The server's listening line, from its log; null until it is there. A host that ended says why. */
  const listeningUrl = async (poll: number): Promise<{ url: string | null; ended: string | null }> => {
    if (rec.kind === "direct") return { url: parseListeningUrl(readLogHead(id)), ended: exited() ? "the server exited before it started listening" : null };
    await pullHostOutput(rec.handle.hostId!, output);
    const url = parseListeningUrl(output.lines.join("\n").replace(ANSI_RE, ""));
    if (url) return { url, ended: null };
    if (output.ended) return { url: null, ended: output.ended === "the server exited" ? "the server exited before it started listening" : output.ended };
    // The log is the first word; every Nth poll the registry is asked too (a host that died writes nothing).
    if (poll > 0 && poll % LIVENESS_EVERY_POLLS === 0 && (await hostState(targetOf(rec))) === "gone") {
      return { url: null, ended: "the server exited before it started listening" };
    }
    return { url: null, ended: null };
  };
  /** Wait for the listening line and an authenticated answer, then record the
   *  server. The failure reason, or null once it is recorded. A throw (the
   *  directory check on a log read or the final state write) is a failure. */
  const becomeHealthy = async (): Promise<string | null> => {
    let url: string | null = null;
    for (let poll = 0; Date.now() < deadline; poll++) {
      const seen = await listeningUrl(poll);
      url = seen.url;
      if (url) break;
      if (seen.ended) return seen.ended;
      await sleep(POLL_MS);
    }
    if (!url) return "the server did not report a listening address in time";

    rec.handle.url = url;
    let last: ProbeResult = { ok: false };
    while (Date.now() < deadline) {
      last = await probe(url, password, healthTimeoutMs);
      if (last.ok) break;
      if (exited()) return "the server exited before it answered";
      await sleep(POLL_MS);
    }
    if (!last.ok) return `the server did not answer an authenticated info request${last.status ? ` (HTTP ${last.status})` : ""}`;

    rec.handle.version = last.version;
    rec.healthyAt = Date.now();
    writeState(rec); // a directory swapped mid-start makes this throw (S12)
    return null;
  };
  let failure: string | null;
  try {
    failure = await becomeHealthy();
  } catch (e) {
    failure = (e as Error).message;
  }
  if (failure !== null) return fail(failure);
  return rec;
}

/* ────────────────────────────────────────────────────────────────────────── *
 * Stop
 * ────────────────────────────────────────────────────────────────────────── */

/** Stop the harness's server: ask its host to stop, remove state and log, drop it
 *  from the map. Idempotent; concurrent calls share one stop.
 *
 *  Resolves true when the server is confirmed stopped (or there was none).
 *  false means the stop was not confirmed (a host that does not answer or has
 *  not left: "unknown" is never proof, I3): the server may still be running, so
 *  its record stays registered (marked for a re-probe) and its state files stay,
 *  and the next sweep, `ensure` or boot judges it again. A caller must not
 *  treat it as gone (the idle sweep keeps its hub open). */
export function stopOpencodeServer(harnessId: string): Promise<boolean> {
  const existing = stopping.get(harnessId);
  if (existing) return existing;
  const inflight = starting.get(harnessId);
  const p = (async (): Promise<boolean> => {
    // A start still in flight finishes (or fails) first, so its server is
    // registered before it is stopped.
    await inflight?.catch(() => {});
    const rec = servers.get(harnessId);
    servers.delete(harnessId);
    let stopped: boolean;
    if (rec) {
      stopped = await terminate(targetOf(rec));
      if (!stopped) {
        rec.healthyAt = 0;
        if (!servers.has(harnessId)) servers.set(harnessId, rec);
      }
    } else {
      // Nothing in memory: a state file may still describe a server (not yet
      // adopted, or left by a crashed start). Stop its recorded host.
      // Only a state file that really is this harness's (same checks as
      // adoption: filed under its own name, a host or session of its own) may
      // name what to stop; anything else is a planted file and is just removed
      // (and this harness's own server hosts are stopped, never another's).
      const state = readStateFile(statePath(harnessId));
      const own = state !== null && state.harnessId === harnessId && statePath(state.harnessId) === statePath(harnessId);
      stopped = await terminate(
        own
          ? { harnessId, hostId: state.hostId, legacy: state.tmuxSession !== null, direct: kindOfState(state) === "direct", hostPid: state.hostPid }
          : { harnessId, direct: hostIsDirect() },
      );
    }
    if (!stopped) {
      console.warn("[opencode-server] could not confirm the OpenCode server stopped; keeping its state for the next check");
      return false;
    }
    removeFiles(harnessId, { log: true });
    return true;
  })().finally(() => {
    stopping.delete(harnessId);
  });
  stopping.set(harnessId, p);
  return p;
}

/**
 * "Stop all tasks and quit": stop every server this core holds (started by it, or adopted at boot), whatever it is doing,
 * each through `stopOpencodeServer` (its host is asked to stop, confirmed; never signalled by name). It is the one way
 * the quit reaches an OpenCode server: `stopAllOnQuit` leaves every server host to this module, because only this module
 * stops an `opencode serve`. A server another instance of the data folder started is not in the map and stays. Returns
 * the harness ids whose server is confirmed stopped; one that did not answer keeps its record and state for the next boot.
 */
export async function stopAllOpencodeServers(): Promise<string[]> {
  const ids = [...servers.keys()];
  const stopped = await Promise.all(ids.map((id) => stopOpencodeServer(id).catch(() => false)));
  return ids.filter((_, i) => stopped[i]);
}

/* ────────────────────────────────────────────────────────────────────────── *
 * Ensure / adopt
 * ────────────────────────────────────────────────────────────────────────── */

type Verdict = "ok" | "dead" | "unresponsive";

/** Decide a server's fate. "dead" needs positive proof (host gone, connection
 *  refused, or our password rejected twice); any other failure from a host that
 *  is still there (timeout, reset, odd status) is "unresponsive": it may be
 *  busy, so it is kept (I3). */
async function classify(
  url: string,
  password: string,
  host: TerminateTarget,
  timeoutMs: number = healthTimeoutMs,
): Promise<{ verdict: Verdict; version?: string }> {
  if ((await hostState(host)) === "gone") return { verdict: "dead" };
  let res = await probe(url, password, timeoutMs);
  if (res.timedOut) res = await probe(url, password, timeoutMs * 2);
  if (res.ok) return { verdict: "ok", version: res.version };
  if (res.refused) return { verdict: "dead" };
  if (res.status === 401) {
    // One more look: only a 401 that persists means "not our server".
    const again = await probe(url, password, timeoutMs);
    if (again.ok) return { verdict: "ok", version: again.version };
    if (again.status === 401 || again.refused) return { verdict: "dead" };
    res = again;
  }
  // A reset, a closed socket, a timeout or an odd status: the host decides.
  if ((await hostState(host)) === "gone") return { verdict: "dead" };
  return { verdict: "unresponsive" };
}

/**
 * What a caller that wants to stop a server on its own judgment (the idle
 * sweep) may conclude about the harness's in-memory server, with the manager's
 * own proof rules:
 *  - `"dead"`: positive proof only (the host is gone, the connection was
 *    refused, or our password was rejected twice). Safe to clear and replace.
 *  - `"alive"`: it answered an authenticated `GET /api/info`.
 *  - `"unresponsive"`: no proof either way (a timeout, a reset, an odd status)
 *    with a host that is still there. May be busy: never a reason to kill (I3).
 *  - `"unknown"`: this core holds no server for the harness, or it is being
 *    started or stopped right now, so there is nothing to judge.
 * Read-only: it removes and signals nothing. `timeoutMs` bounds each probe
 * (default: the health timeout); a timed-out probe is retried once at twice that.
 */
export async function classifyOpencodeServer(
  harnessId: string,
  timeoutMs?: number,
): Promise<"dead" | "alive" | "unresponsive" | "unknown"> {
  const rec = servers.get(harnessId);
  if (!rec || starting.has(harnessId) || stopping.has(harnessId)) return "unknown";
  const bound = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : healthTimeoutMs;
  const res = await classify(rec.handle.url, rec.handle.password, targetOf(rec), bound);
  // Replaced, restarted or stopped while we probed: the verdict is about a
  // server that is no longer the harness's, so it says nothing about this one.
  if (servers.get(harnessId) !== rec || starting.has(harnessId) || stopping.has(harnessId)) return "unknown";
  if (res.verdict === "ok") {
    rec.healthyAt = Date.now();
    if (res.version) rec.handle.version = res.version;
    return "alive";
  }
  return res.verdict;
}

async function healthy(rec: ServerRecord): Promise<Verdict> {
  if (Date.now() - rec.healthyAt < healthCacheMs) return "ok";
  const res = await classify(rec.handle.url, rec.handle.password, targetOf(rec));
  if (res.verdict === "ok") {
    rec.healthyAt = Date.now();
    if (res.version) rec.handle.version = res.version;
  }
  return res.verdict;
}

/** What decides, mid-flight, whether adoption may still destroy anything. */
interface AdoptCtx {
  /** Boot adoption's budget ran out: the server was kept as unhealthy, so a
   *  late "dead" verdict must not clean it up. */
  expired?: boolean;
  /** The caller's busy gate (ensure): a busy server is never cleaned up while
   *  its host is still there. */
  busy?: () => boolean;
}

function recordFromState(state: StateFile, healthyAt: number, version?: string): ServerRecord {
  return {
    kind: kindOfState(state),
    handle: {
      harnessId: state.harnessId,
      url: state.url,
      password: state.password,
      tmuxSession: state.tmuxSession,
      ...(state.hostId ? { hostId: state.hostId } : {}),
      startedAt: state.startedAt,
      version: version ?? state.version,
    },
    hostPid: state.hostPid,
    fingerprint: state.fingerprint,
    lastActivity: Date.now(),
    healthyAt,
  };
}

/** Adopt the server a state file describes. A server that answers is adopted;
 *  one that is only slow is adopted too, marked unhealthy (`healthyAt: 0`), so
 *  the next `ensure` re-probes it instead of replacing it; one provably gone,
 *  or a file that cannot be trusted, is cleaned up. */
async function adoptState(file: string, only?: string, ctx: AdoptCtx = {}): Promise<ServerRecord | null> {
  const state = readStateFile(file);
  // Boot adoption must not touch a server this process is starting or holds.
  if (state && only === undefined && (starting.has(state.harnessId) || servers.has(state.harnessId))) return null;
  if (
    state &&
    statePath(state.harnessId) === file &&
    (only === undefined || state.harnessId === only) &&
    kindOfState(state) === "direct" &&
    !isOwnDirectChild(state.hostPid) &&
    state.hostPid !== undefined &&
    pidAlive(state.hostPid)
  ) {
    // The direct host, naming a live pid that is not a child of this process:
    // maybe a server an earlier core spawned and left running, maybe a planted
    // file. Nothing proves either, so it is neither adopted nor signalled, and
    // the file is kept: deleting it would lose the only record of a possibly
    // live server's password. (A dead pid is proof enough: that file goes.)
    return null;
  }
  if (
    !state ||
    statePath(state.harnessId) !== file ||
    (only !== undefined && state.harnessId !== only) ||
    // The direct host: only a live child this process spawned is provably ours
    // (see the file header). A file naming a dead pid (or none) is removed
    // through the guarded remove; a live foreign pid was kept above.
    (kindOfState(state) === "direct" && !isOwnDirectChild(state.hostPid))
  ) {
    // Unreadable, a symlink, wrong owner/mode, planted, or filed under the wrong name.
    const stem = path.basename(file, ".json");
    removeGuarded(file, path.join(serverDir(), `${stem}.env`));
    return null;
  }
  // A host whose `<id>.json` is gone was released (a quit, `stopIdleOpencodeServersSync`) or forced to end: it leaves within about 30 s and ends
  // its server with it. Adopting that server would hand a run a server that dies under it, so it is not adopted. Nothing is signalled and the
  // files stay for a later boot or `ensure` to judge once the host has gone (the next `ensure` starts a server of its own).
  if (state.hostId !== undefined && kindOfState(state) === "host" && readHostState(dataDir, state.hostId).kind === "missing") return null;
  const target: TerminateTarget = {
    harnessId: state.harnessId,
    hostId: state.hostId,
    legacy: state.tmuxSession !== null,
    direct: kindOfState(state) === "direct",
    hostPid: state.hostPid,
  };
  const gone = async (): Promise<null> => {
    if (ctx.expired) return null;
    // Files go only once the stop is confirmed; otherwise the state stays for
    // the next ensure or boot to judge again.
    if (await terminate(target)) removeFiles(state.harnessId, { log: true });
    return null;
  };
  if (state.url === "") return gone();
  const res = await classify(state.url, state.password, target);
  if (res.verdict === "dead") {
    let busy = false;
    try {
      busy = ctx.busy?.() ?? false;
    } catch {
      busy = true;
    }
    if (busy && (await hostState(target)) !== "gone") return recordFromState(state, 0);
    return gone();
  }
  return recordFromState(state, res.verdict === "ok" ? Date.now() : 0, res.version);
}

/** True only when the server answered `GET /api/session/active` (bounded by
 *  `restartGateTimeoutMs`) with no session executing. Any failure is false. */
async function serverReportsIdle(h: OpencodeServerHandle): Promise<boolean> {
  try {
    const client = createOpencodeClient(
      { url: h.url, password: h.password },
      { timeoutMs: restartGateTimeoutMs, ...(fetchImpl ? { fetchImpl } : {}) },
    );
    return Object.keys(await client.activeSessions()).length === 0;
  } catch {
    return false;
  }
}

function specBusy(spec: OpencodeServerSpec): boolean {
  if (!spec.isBusy) return false;
  try {
    return spec.isBusy();
  } catch {
    return true; // an unanswerable gate never lets a restart through (I3)
  }
}

async function ensureInner(spec: OpencodeServerSpec): Promise<OpencodeServerHandle> {
  const id = spec.harnessId;
  await stopping.get(id);
  const fingerprint = fingerprintOf(spec);
  let rec = servers.get(id);
  if (!rec) {
    // Not in memory (boot adoption not run, or it ran before this harness
    // existed): a server from an earlier core is reused.
    ensureServerDir();
    const adopted = await adoptState(statePath(id), id, { busy: spec.isBusy ? () => specBusy(spec) : undefined });
    if (adopted) {
      servers.set(id, adopted);
      rec = adopted;
    }
  }
  if (rec) {
    let verdict = await healthy(rec);
    // A settings change hands back the running server as `stale` (kept for the
    // turn that's using it): never on the 5 s health cache alone, which can still
    // vouch for a server that just died. Probe it for real first.
    if (verdict === "ok" && rec.fingerprint !== fingerprint) {
      rec.healthyAt = 0;
      verdict = await healthy(rec);
    }
    if (verdict === "unresponsive") throw new Error("The OpenCode server is not responding.");
    if (verdict === "ok") {
      rec.lastActivity = Date.now();
      if (rec.fingerprint === fingerprint) return rec.handle;
      // Started with other settings (bin, env or cwd changed since).
      if (specBusy(spec)) return { ...rec.handle, stale: true };
      // C4: agetor's own view (turns, cards, lingers) can miss work the server
      // is doing for nobody agetor tracks (a pending wake, subagents whose
      // linger ended). Ask the server itself, bounded: an executing session, or
      // no answer, keeps it. The busy gate is asked again after the await.
      if (!(await serverReportsIdle(rec.handle)) || specBusy(spec)) return { ...rec.handle, stale: true };
    }
    if (verdict === "dead") {
      // Re-check the host right before destroying anything: a refused
      // connection or a persistent 401 from a host that is still there, with a
      // turn running, is not a licence to restart (I3).
      if ((await hostState(targetOf(rec))) !== "gone" && specBusy(spec)) {
        throw new Error("The OpenCode server is not responding.");
      }
    }
    servers.delete(id);
    if (!(await terminate(targetOf(rec)))) {
      // Not confirmed stopped: it may still run (and hold sessions), so it stays
      // registered with its state, to be probed again on the next ensure.
      rec.healthyAt = 0;
      if (!servers.has(id)) servers.set(id, rec);
      throw new Error("The OpenCode server is not responding.");
    }
    removeFiles(id, { log: true });
  }
  rec = await startServer(spec, fingerprint);
  servers.set(id, rec);
  return rec.handle;
}

/** The harness's server, started if needed. One start per harness at a time:
 *  concurrent callers share the in-flight promise (I2). */
export function ensureOpencodeServer(spec: OpencodeServerSpec): Promise<OpencodeServerHandle> {
  const inflight = starting.get(spec.harnessId);
  if (inflight) return inflight;
  const p = ensureInner(spec).finally(() => {
    starting.delete(spec.harnessId);
  });
  starting.set(spec.harnessId, p);
  return p;
}

/** Boot: keep the servers a previous core left running, clean up the ones that
 *  are provably gone. Servers are judged in parallel under one overall budget;
 *  a server still undecided when it runs out is kept as unhealthy (the next
 *  `ensure` re-probes it), never killed. A server that is only slow is kept. */
export async function adoptOpencodeServers(): Promise<OpencodeServerHandle[]> {
  let names: string[];
  try {
    ensureServerDir();
    names = readdirSync(serverDir()).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  const adopted: OpencodeServerHandle[] = [];
  const ctx: AdoptCtx = {};
  const undecided = new Map<string, ServerRecord>(); // file → fallback record
  const register = (rec: ServerRecord): void => {
    if (servers.has(rec.handle.harnessId)) return;
    servers.set(rec.handle.harnessId, rec);
    adopted.push(rec.handle);
  };
  const tasks = names.map(async (name) => {
    const file = path.join(serverDir(), name);
    try {
      const state = readStateFile(file);
      if (state && state.url !== "" && statePath(state.harnessId) === file) undecided.set(file, recordFromState(state, 0));
      const rec = await adoptState(file, undefined, ctx);
      undecided.delete(file);
      if (rec && !ctx.expired) register(rec);
      else if (rec && ctx.expired && servers.get(rec.handle.harnessId)?.healthyAt === 0 && rec.healthyAt !== 0) {
        // Decided healthy after the budget: upgrade the fallback entry.
        servers.get(rec.handle.harnessId)!.healthyAt = rec.healthyAt;
      }
    } catch {
      undecided.delete(file);
      /* one bad entry must not stop the rest */
    }
  });
  const settled = Promise.allSettled(tasks);
  lastAdoption = settled;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<"budget">((resolve) => {
    timer = setTimeout(() => resolve("budget"), adoptBudgetMs);
  });
  const outcome = await Promise.race([settled.then(() => "done" as const), budget]);
  if (timer) clearTimeout(timer);
  if (outcome === "budget") {
    ctx.expired = true;
    for (const rec of undecided.values()) register(rec);
    undecided.clear();
  }
  return adopted;
}

export function getOpencodeServer(harnessId: string): OpencodeServerHandle | null {
  return servers.get(harnessId)?.handle ?? null;
}

/* ────────────────────────────────────────────────────────────────────────── *
 * Idle
 * ────────────────────────────────────────────────────────────────────────── */

export function noteOpencodeActivity(harnessId: string, now: number = Date.now()): void {
  const rec = servers.get(harnessId);
  if (rec) rec.lastActivity = now;
}

/**
 * The event hub gave up on this harness's server: forget the cached health
 * verdict so the next `ensure` probes it again (and replaces it when it is
 * provably gone) instead of handing out a dead url for up to the cache window.
 * Never stops or signals anything.
 */
export function noteOpencodeServerLost(harnessId: string): void {
  const rec = servers.get(harnessId);
  if (rec) rec.healthyAt = 0;
}

function busy(isBusy: (harnessId: string) => boolean, id: string): boolean {
  try {
    return isBusy(id);
  } catch {
    return true; // an unanswerable gate never lets a stop through (I3)
  }
}

/** Stop every server idle for at least the idle window whose `isBusy` is false.
 *  Returns the ids confirmed stopped (see `stopOpencodeServer`). */
export async function opencodeIdleSweep(now: number, isBusy: (harnessId: string) => boolean): Promise<string[]> {
  const stopped: string[] = [];
  for (const [id, rec] of [...servers]) {
    if (now - rec.lastActivity < idleMs) continue;
    if (starting.has(id) || busy(isBusy, id)) continue;
    // A stop that was not confirmed is not reported: the server may still run,
    // so the caller keeps its hub, and the next sweep judges it again.
    if (await stopOpencodeServer(id)) stopped.push(id);
  }
  return stopped;
}

/** A bounded synchronous `ps`; null when it failed or timed out. */
function psSync(args: string[]): string | null {
  const res = coreSpawnSync(psBin, args, { stdio: ["ignore", "pipe", "ignore"], env: childEnv(), timeout: syncPsTimeoutMs, encoding: "utf8" });
  if (res.error || typeof res.status !== "number") return null;
  return typeof res.stdout === "string" ? res.stdout : "";
}

/** Which of `pids` are still running, synchronously. A pid `kill(pid, 0)`
 *  cannot find is dead; one it finds is dead only if `ps` shows it as a zombie
 *  (a direct child this core has not reaped yet: the event loop that would
 *  reap it does not run during a synchronous quit). A failed `ps` keeps every
 *  such pid counted as running. */
function runningPidsSync(pids: number[]): Set<number> {
  const maybe = pids.filter(pidAlive);
  const running = new Set<number>(maybe);
  if (maybe.length === 0 || process.platform === "win32") return running;
  const out = psSync(["-o", "pid=,stat=", "-p", maybe.join(",")]);
  if (out === null) return running;
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\S+)/.exec(line);
    if (m && m[2]!.startsWith("Z")) running.delete(Number(m[1]));
  }
  return running;
}

/**
 * A real quit that cannot await (Electrobun's `quit()` runs synchronous FFI
 * right after the before-quit event): stop every in-memory server that is not
 * busy, fully synchronously. A server on an agent host is RELEASED: the host's
 * `<id>.json` is deleted, which makes the host end its agent and itself within
 * its state check (plan §3.1 rule 5) and needs no connection, no await and no
 * signal; the direct test host gets SIGTERM, to the child this core spawned. A
 * server of an earlier build (legacy session) is not ours to stop and is left as it is.
 * Then one shared wait of at most `syncStopWaitMs` for the host (or child)
 * process to exit; nothing is escalated. A stop counts as done, and the
 * server's state and log files go (only from a server dir that still checks
 * out), only when that process is dead: a server whose release could not be
 * made, or whose process outlived the wait, is NOT stopped. It stays
 * registered and its state file (its password included) stays for the next
 * boot to judge (a host that is gone reads as dead there, and is cleaned up).
 * Never throws; returns the stopped ids.
 */
export function stopIdleOpencodeServersSync(isBusy: (harnessId: string) => boolean): string[] {
  const released: Array<{ id: string; rec: ServerRecord; pids: number[] }> = [];
  for (const [id, rec] of [...servers]) {
    try {
      if (starting.has(id) || busy(isBusy, id)) continue;
      if (rec.kind === "legacy") continue; // an earlier build's legacy session: the quit cannot wait on the follower; the idle sweep ends it (`terminate`)
      if (rec.kind === "host") {
        const hostId = rec.handle.hostId;
        if (!hostId) continue;
        const st = readHostState(dataDir, hostId);
        if (st.kind === "ok") {
          if (!isOurServerHost(st.state, id)) continue; // not this harness's server host: leave it alone
          unlinkSync(hostPaths(dataDir, hostId).state); // the release
          released.push({ id, rec, pids: [st.state.host.pid] });
        } else if (st.kind === "missing") {
          released.push({ id, rec, pids: [] }); // no state: the host already ended or was released
        }
      } else {
        const child = rec.hostPid === undefined ? undefined : directProcs.get(rec.hostPid);
        if (child && child.exitCode === null && child.pid !== process.pid) {
          child.kill("SIGTERM");
          released.push({ id, rec, pids: [child.pid] });
        } else {
          released.push({ id, rec, pids: [] }); // nothing of ours to stop (see `terminate`)
        }
      }
    } catch {
      /* best-effort: a quit never throws */
    }
  }
  const stopped: string[] = [];
  const deadline = Date.now() + syncStopWaitMs;
  let left = released;
  for (;;) {
    let running: Set<number>;
    try {
      running = runningPidsSync(left.flatMap((k) => k.pids));
    } catch {
      break;
    }
    const next: typeof left = [];
    for (const k of left) {
      if (k.pids.some((pid) => running.has(pid))) {
        next.push(k);
        continue;
      }
      try {
        if (servers.get(k.id) === k.rec) servers.delete(k.id);
        removeFiles(k.id, { log: true });
        stopped.push(k.id);
      } catch {
        /* best-effort: a quit never throws */
      }
    }
    left = next;
    if (left.length === 0 || Date.now() >= deadline) break;
    Bun.sleepSync(SYNC_STOP_POLL_MS);
  }
  if (left.length > 0) {
    console.warn("[opencode-server] an OpenCode server was still running after the quit's wait; keeping its state for the next boot");
  }
  return stopped;
}

/** Test-only helpers; production code never calls these. */
export const __forTest = {
  /** Authenticated `/api/info` probe (production uses it internally through `healthy`). */
  checkHealth: checkOpencodeServerHealth,
  /** Forget every in-memory server (their hosts are left alone). */
  forget(): void {
    servers.clear();
    starting.clear();
    stopping.clear();
  },
  /** SIGKILL every direct-host child this process still holds. */
  reapDirect(): void {
    for (const child of directProcs.values()) child.kill("SIGKILL");
  },
  setIdleMs(ms: number): void {
    idleMs = ms;
  },
  setStartBudgetMs(ms: number): void {
    startBudgetMs = ms;
  },
  setHealthCacheMs(ms: number): void {
    healthCacheMs = ms;
  },
  setHealthTimeoutMs(ms: number): void {
    healthTimeoutMs = ms;
  },
  setAdoptBudgetMs(ms: number): void {
    adoptBudgetMs = ms;
  },
  setSyncPsTimeoutMs(ms: number): void {
    syncPsTimeoutMs = ms;
  },
  setStopWaitsMs(answerMs: number, exitMs: number): void {
    stopAnswerMs = answerMs;
    stopExitMs = exitMs;
  },
  /** Make the mode-bit check of a state file see another platform (null restores it). */
  setPlatform(p: NodeJS.Platform | null): void {
    platformOverride = p;
  },
  setSyncStopWaitMs(ms: number): void {
    syncStopWaitMs = ms;
  },
  setStopGraceMs(ms: number): void {
    stopGraceMs = ms;
  },
  setRestartGateTimeoutMs(ms: number): void {
    restartGateTimeoutMs = ms;
  },
  setProbeMaxBytes(n: number): void {
    probeMaxBytes = n;
  },
  /** Resolves once every judgement of the last `adoptOpencodeServers` call has
   *  settled, including those still running when its budget returned. */
  adoptionSettled(): Promise<void> {
    return lastAdoption.then(() => {});
  },
  /** Replace the `ps` binary (null restores `/bin/ps`). */
  setPsBin(bin: string | null): void {
    psBin = bin ?? "/bin/ps";
  },
  /** Replace `fetch` for every request this module makes: the health probes
   *  and the restart gate (null restores it). */
  setFetchImpl(f: typeof fetch | null): void {
    fetchImpl = f;
  },
  /** Point the manager at a private directory (one per test). */
  setServerDir(dir: string | null): void {
    serverDirOverride = dir;
  },
  restoreDefaults(): void {
    idleMs = OPENCODE_SERVER_IDLE_MS;
    startBudgetMs = DEFAULT_START_BUDGET_MS;
    healthCacheMs = DEFAULT_HEALTH_CACHE_MS;
    healthTimeoutMs = DEFAULT_HEALTH_TIMEOUT_MS;
    adoptBudgetMs = DEFAULT_ADOPT_BUDGET_MS;
    syncPsTimeoutMs = DEFAULT_SYNC_PS_TIMEOUT_MS;
    stopAnswerMs = DEFAULT_STOP_ANSWER_MS;
    stopExitMs = DEFAULT_STOP_EXIT_MS;
    platformOverride = null;
    syncStopWaitMs = DEFAULT_SYNC_STOP_WAIT_MS;
    stopGraceMs = DEFAULT_STOP_GRACE_MS;
    restartGateTimeoutMs = DEFAULT_RESTART_GATE_TIMEOUT_MS;
    probeMaxBytes = OPENCODE_MAX_RESPONSE_BYTES;
    psBin = "/bin/ps";
    fetchImpl = null;
    serverDirOverride = null;
    legacyEnder = endLegacyOpencodeServer;
  },
  /** Stand in for the legacy follower's end of a tmux-hosted server (restored by `reset`). */
  setLegacyEnder(fn: typeof endLegacyOpencodeServer | null): void {
    legacyEnder = fn ?? endLegacyOpencodeServer;
  },
  statePath,
  logPath,
  envPath,
  sessionNameFor,
  serverDir,
  safeId,
  redact,
  hostIsDirect,
  readStateFile,
  kindOfState,
  findServerHosts,
  dirTag,
  verifyServerDir,
  ensureServerDir,
  writePrivateFile,
};
