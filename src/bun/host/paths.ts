// Where a host's files live (docs/plans/agent-host-claude-sdk.md §3.1, P18).
//
//   <dataDir>/hosts/             folder, 0700
//     <id>.launch                0600, read and deleted by the host at once
//     <id>.json                  0600, the state, replaced by atomic rename
//     <id>.cancel                0600, written by the core for a host that has no `.json` yet; the host
//                                checks it after it writes `.json` and before it starts the agent
//     <id>.log                   0600, append-only NDJSON records
//     <id>.sock                  the socket (macOS, Linux)
//
// `<id>` is 12 hex characters. Takes the data dir as an argument: the host must not
// import db-path.ts, which creates the data dir and pins it for tests.

import { createHash, randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import path from "node:path";
import { isHostId, type Endpoint } from "./protocol.ts";

/** A unix socket path may be at most this many bytes in `<dataDir>/hosts`; macOS allows 103
 *  (F28), and the margin leaves room for the NUL and any wrapper. */
export const MAX_SOCKET_PATH_BYTES = 100;

export interface HostPaths {
  dir: string;
  launch: string;
  state: string;
  /** The core's "do not start the agent" marker for a host still starting (`stopHost`). */
  cancel: string;
  log: string;
  /** `<dataDir>/hosts/<id>.sock`, the preferred socket path (see `socketPathFor` for the one in use). */
  sock: string;
}

export function hostsDir(dataDir: string): string {
  return path.join(dataDir, "hosts");
}

export function newHostId(): string {
  return randomBytes(6).toString("hex");
}

export function hostPaths(dataDir: string, id: string): HostPaths {
  if (!isHostId(id)) throw new Error(`invalid host id: ${JSON.stringify(id)}`);
  const dir = hostsDir(dataDir);
  return {
    dir,
    launch: path.join(dir, `${id}.launch`),
    state: path.join(dir, `${id}.json`),
    cancel: path.join(dir, `${id}.cancel`),
    log: path.join(dir, `${id}.log`),
    sock: path.join(dir, `${id}.sock`),
  };
}

/** Create `<dataDir>/hosts` with mode 0700 and tighten an existing one. */
export function ensureHostsDir(dataDir: string): string {
  const dir = hostsDir(dataDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(dir, 0o700);
  return dir;
}

/** The folder that holds sockets whose preferred path is too long. */
export function fallbackSocketDir(uid: number, tmpBase = "/tmp"): string {
  return path.join(tmpBase, `agetor-${uid}`);
}

/**
 * The socket path for host `id`: `<dataDir>/hosts/<id>.sock` when it is at most 100 bytes,
 * else `/tmp/agetor-<uid>/<hash>.sock` where `<hash>` is 16 hex characters of the preferred
 * path's SHA-256. Pure: it does not create the fallback folder (`ensureSocketDir` does).
 */
export function socketPathFor(dataDir: string, id: string, uid: number, tmpBase = "/tmp"): string {
  const preferred = hostPaths(dataDir, id).sock;
  if (Buffer.byteLength(preferred) <= MAX_SOCKET_PATH_BYTES) return preferred;
  const hash = createHash("sha256").update(preferred).digest("hex").slice(0, 16);
  return path.join(fallbackSocketDir(uid, tmpBase), `${hash}.sock`);
}

/**
 * Make sure the folder of `socketPath` is safe to listen in. `<dataDir>/hosts` is made 0700.
 * The fallback folder must be a real directory (not a link), owned by `uid`, mode 0700: a
 * mismatch throws rather than being repaired, because someone else made it. A fresh one is
 * created with 0700.
 */
export function ensureSocketDir(dataDir: string, socketPath: string, uid: number, tmpBase = "/tmp"): void {
  const dir = path.dirname(socketPath);
  if (dir === hostsDir(dataDir)) {
    ensureHostsDir(dataDir);
    return;
  }
  if (dir !== fallbackSocketDir(uid, tmpBase)) throw new Error(`unexpected socket folder: ${dir}`);
  let created = false;
  try {
    mkdirSync(dir, { mode: 0o700 });
    created = true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  if (created && process.platform !== "win32") chmodSync(dir, 0o700);
  const st = lstatSync(dir); // lstat: a link is not a directory here
  if (!st.isDirectory()) throw new Error(`${dir} is not a real directory`);
  if (process.platform === "win32") return; // no owner or mode bits (F24)
  if (st.uid !== uid) throw new Error(`${dir} is owned by uid ${st.uid}, not ${uid}`);
  if ((st.mode & 0o777) !== 0o700) throw new Error(`${dir} has mode ${(st.mode & 0o777).toString(8)}, not 700`);
}

/** The transport: loopback TCP on Windows, a unix socket elsewhere. `override` is for tests. */
export function defaultTransport(override?: "unix" | "tcp"): "unix" | "tcp" {
  return override ?? (process.platform === "win32" ? "tcp" : "unix");
}

/** The endpoint a host would listen on before it knows its TCP port. */
export function plannedEndpoint(
  dataDir: string,
  id: string,
  uid: number,
  transport: "unix" | "tcp",
  tmpBase = "/tmp",
): Endpoint {
  return transport === "tcp"
    ? { kind: "tcp", host: "127.0.0.1", port: 0 }
    : { kind: "unix", path: socketPathFor(dataDir, id, uid, tmpBase) };
}
