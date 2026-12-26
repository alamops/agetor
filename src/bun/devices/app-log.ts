// What an app wrote to the log of its device, from the file agent-device keeps
// of it (docs/architecture/devices.md#agents). Its own way to read the file
// begins at the oldest line and gives 500, where the newest count.

import { closeSync, fstatSync, readSync } from "node:fs";
import type { DevicePlatform } from "../../shared/device.ts";
import { openReadNoFollow } from "../no-follow.ts";

const READ_BYTES = 4 * 1024 * 1024;
const LINES = 100;
const LINE_LENGTH = 500;
/** The emulator writes this to the log of every app, each second. */
const EMULATOR_SAYS = /EGL_emulation\b.*app_time_stats/;
/** `2026-12-26 10:30:37.080 Df Shop[38600:1c604] (UIKitCore) [com.apple.UIKit:Focus] looked`: what kind of line it is, the app, the library that wrote it if not the app itself, and for whom. */
const IOS_LINE = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+\s+(\w+)\s+(.*?)\[\d+:[0-9a-f]+\]\s+(?:\(([^)]*)\)\s+)?(?:\[([\w.-]+):)?/;
/** Through these an app writes itself: NSLog, a build made for debugging, and Flutter. */
const WRITES_FOR_APP = /^(Foundation|Flutter)$|\.debug\.dylib$/;
const ENDS_APP = /Terminating app due to|Fatal error/;

function isOfApp(line: string, [, kind, app, library, by = ""]: RegExpExecArray): boolean {
  if (by.startsWith("com.apple.dt.")) return false;
  if (kind === "F" || ENDS_APP.test(line)) return true;
  if (by.startsWith("com.apple.")) return kind === "E" && by === "com.apple.CFNetwork";
  return by !== "" || !library || library === app || WRITES_FOR_APP.test(library);
}

/** Its last lines. On iOS the parts of the system inside an app write there too, and Apple's test system very much: of them only what a developer has to know is kept. */
export function appLines(log: string, platform: DevicePlatform): string[] {
  const lines = log.split(/\r?\n/);
  let mine = false;
  const kept = platform === "android"
    ? lines.filter((l) => !EMULATOR_SAYS.test(l))
    : lines.filter((l) => {
      // One without a time goes on with the one before it.
      const facts = IOS_LINE.exec(l);
      if (facts) mine = isOfApp(l, facts);
      return mine;
    });
  return kept.filter((l) => l.trim()).slice(-LINES).map((l) => l.slice(0, LINE_LENGTH));
}

/** The end of the file. It begins with a whole line. */
export function endOfLog(file: string): string {
  const fd = openReadNoFollow(file);
  try {
    const { size } = fstatSync(fd);
    const from = Math.max(0, size - READ_BYTES);
    const bytes = Buffer.alloc(size - from);
    const text = bytes.toString("utf8", 0, readSync(fd, bytes, 0, bytes.length, from));
    return from ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    closeSync(fd);
  }
}
