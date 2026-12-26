import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { appLines, endOfLog } from "./app-log.ts";

test("of what the system writes in an iPhone app only what a developer has to know is kept", () => {
  const at = "2026-12-26 10:30:37.080";
  const mine = [
    `${at} Df Shop[38600:1c604] [com.acme.shop:shop] paid by Ana é`,
    "for two shirts",
    `${at} Df Shop[38600:1a682] (Foundation) [cart] is empty`,
    `${at} Df Shop[38600:1a682] (Shop.debug.dylib) no subsystem`,
    `${at} E  Shop[38600:1a682] (CFNetwork) [com.apple.CFNetwork:Default] Connection failed`,
    `${at} F  Shop[38600:1a682] (SwiftUI) [com.apple.runtime-issues:SwiftUI] Publishing changes from background threads`,
    `${at} Df Shop[38600:1a682] (CoreFoundation) *** Terminating app due to uncaught exception`,
  ];
  const others = [
    'Filtering the log data using "subsystem == \\"com.acme.shop\\""',
    "Timestamp               Ty Process[PID:TID]",
    `${at} Df Shop[38600:1c604] [com.apple.dt.xctest:Default] Current tree:`,
    "Application, 0x103fa1cc0, pid: 38600",
    `${at} F  Shop[38600:1c604] [com.apple.dt.xctest:Default] no match`,
    `${at} A  Shop[38600:17bd6] (UIKitCore) send control actions`,
    `${at} E  Shop[38600:184f0] (CoreHaptics)        CHHapticPattern.mm:487   +[CHHapticPattern patternForKey:error:]: Failed to read`,
    `${at} E  Shop[38600:184f0] [com.apple.UIKit:UIKBFeedbackGenerator] Error creating CHHapticPattern`,
  ];
  expect(appLines([...others, ...mine, ...others.slice(2)].join("\n"), "ios")).toEqual(mine);
});

test("the last lines are the ones that are told", () => {
  const log = Array.from({ length: 300 }, (_, i) => `I/Shop: line ${i}\nD/EGL_emulation: app_time_stats: avg=1ms`).join("\n");
  const lines = appLines(log, "android");
  expect([lines.length, lines[0], lines.at(-1)]).toEqual([100, "I/Shop: line 200", "I/Shop: line 299"]);
});

test("of a long file the end is read, and a link is not followed", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-app-log-"));
  const file = path.join(dir, "app.log");
  writeFileSync(file, "é".repeat(3 * 1024 * 1024) + "\nI/Shop: the end\n");
  expect(endOfLog(file)).toBe("I/Shop: the end\n");
  symlinkSync(file, path.join(dir, "link.log"));
  expect(() => endOfLog(path.join(dir, "link.log"))).toThrow();
  rmSync(dir, { recursive: true });
});
