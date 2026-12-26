/**
 * One running app per data folder on Windows.
 *
 * macOS brings the running app forward when it is opened again. Windows starts a second process, so that process has to find
 * the first one, ask it to show its window, and leave. Two kinds of named kernel object do it, both private to the user's
 * session: a mutex held by the running app (the system frees it however the app ends), and two events, "show your window" and
 * "done". No port, token or file is involved, so it works while the running app is busy, and nothing is left behind.
 */

import { createHash } from "node:crypto";
import path from "node:path";
import { IS_WINDOWS } from "./platform.ts";

/** One process's handle on the named objects. */
export interface InstanceChannel {
  /** Take the mutex if nobody holds it. */
  tryOwn(): boolean;
  /** Ask the running app to show its window. */
  requestShow(): void;
  /** True once per request. */
  takeShowRequest(): boolean;
  confirmShown(): void;
  takeShown(): boolean;
}

/** `first`: this process is the app. `shown`: the running app has shown its window. `no-answer`: it holds on but never answered. */
export type InstanceClaim = "first" | "shown" | "no-answer";

const CLAIM_POLL_MS = 100;
const CLAIM_REQUEST_EVERY_MS = 1_000;
/** The running app can be busy, still starting, or quitting; the last one ends with its mutex free and this process as the app. */
export const INSTANCE_CLAIM_TIMEOUT_MS = 60_000;
const SHOW_POLL_MS = 250;

export async function claimInstance(
  channel: InstanceChannel,
  deps: { sleep: (ms: number) => Promise<void>; now: () => number } = { sleep: (ms) => Bun.sleep(ms), now: () => Date.now() },
): Promise<InstanceClaim> {
  if (channel.tryOwn()) return "first";
  channel.takeShown(); // an answer an earlier launch did not wait for
  const deadline = deps.now() + INSTANCE_CLAIM_TIMEOUT_MS;
  let requestAt = deps.now();
  while (deps.now() < deadline) {
    // Repeated because two launches at once share one event: the app sees a single request and answers one of them.
    if (deps.now() >= requestAt) {
      channel.requestShow();
      requestAt = deps.now() + CLAIM_REQUEST_EVERY_MS;
    }
    await deps.sleep(CLAIM_POLL_MS);
    if (channel.takeShown()) return "shown";
    if (channel.tryOwn()) return "first";
  }
  return "no-answer";
}

/**
 * Answer later launches: `show` runs for each request, and the launch is told only once it has succeeded (after a failure it asks
 * again). Returns the stop function, for a quit in progress.
 */
export function answerShowRequests(channel: InstanceChannel, show: () => void | Promise<void>): () => void {
  let showing = false;
  let stopped = false;
  const answer = async () => {
    showing = true;
    try {
      await show();
      if (!stopped) channel.confirmShown();
    } catch (err) {
      console.error("[agetor] could not show the window for a second launch:", err);
    } finally {
      showing = false;
    }
  };
  const timer = setInterval(() => {
    if (!showing && channel.takeShowRequest()) void answer();
  }, SHOW_POLL_MS);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

/** The shared name of a data folder's objects. Windows paths ignore case. */
export function instanceName(dataDir: string): string {
  const key = path.resolve(dataDir).toLowerCase();
  return `Local\\Agetor-${createHash("sha256").update(key).digest("hex").slice(0, 24)}`;
}

const WAIT_OBJECT_0 = 0;
/** The mutex's last owner ended without releasing it, which is how every app ends: this caller owns it now. */
const WAIT_ABANDONED = 0x80;
const ASFW_ANY = 0xffffffff;

/** The real objects, or null off Windows or when they can't be made (the port check still keeps two cores apart). */
export function openInstanceChannel(name: string): InstanceChannel | null {
  if (!IS_WINDOWS) return null;
  try {
    const { dlopen, FFIType, ptr } = import.meta.require("bun:ffi") as typeof import("bun:ffi");
    const kernel32Lib = dlopen("kernel32.dll", {
      CreateMutexW: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr], returns: FFIType.u64 },
      CreateEventW: { args: [FFIType.ptr, FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.u64 },
      SetEvent: { args: [FFIType.u64], returns: FFIType.i32 },
      WaitForSingleObject: { args: [FFIType.u64, FFIType.u32], returns: FFIType.u32 },
    });
    const user32Lib = dlopen("user32.dll", {
      AllowSetForegroundWindow: { args: [FFIType.u32], returns: FFIType.i32 },
    });
    const kernel32 = kernel32Lib.symbols;
    const user32 = user32Lib.symbols;
    const wide = (s: string) => Buffer.from(`${s}\0`, "utf16le");
    const mutexName = wide(`${name}-app`);
    const showName = wide(`${name}-show`);
    const shownName = wide(`${name}-shown`);
    // The handles stay open for the life of the process.
    const mutex = kernel32.CreateMutexW(null, 0, ptr(mutexName));
    const show = kernel32.CreateEventW(null, 0, 0, ptr(showName));
    const shown = kernel32.CreateEventW(null, 0, 0, ptr(shownName));
    if (!mutex || !show || !shown) throw new Error("could not create the instance objects");
    const take = (handle: bigint) => kernel32.WaitForSingleObject(handle, 0) === WAIT_OBJECT_0;
    return {
      tryOwn() {
        const r = kernel32.WaitForSingleObject(mutex, 0);
        return r === WAIT_OBJECT_0 || r === WAIT_ABANDONED;
      },
      requestShow() {
        // Windows lets only the process the user just started bring a window forward; pass that on to the running app.
        user32.AllowSetForegroundWindow(ASFW_ANY);
        kernel32.SetEvent(show);
      },
      takeShowRequest: () => take(show),
      confirmShown: () => void kernel32.SetEvent(shown),
      takeShown: () => take(shown),
    };
  } catch (err) {
    console.warn("[agetor] single-instance check unavailable:", err);
    return null;
  }
}
