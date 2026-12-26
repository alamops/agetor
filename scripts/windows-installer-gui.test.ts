import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// The release build is the only other place that compiles this file, and CI does not run it.
const csc = path.join(process.env.WINDIR ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");

test.skipIf(process.platform !== "win32")("the installer wrapper compiles with the in-box compiler", () => {
  expect(existsSync(csc)).toBe(true);
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-installer-"));
  try {
    const out = path.join(dir, "Setup.exe");
    const r = Bun.spawnSync([
      csc, "/nologo", "/target:winexe", "/platform:x64", `/out:${out}`, "/r:System.Windows.Forms.dll",
      path.join(import.meta.dir, "windows-installer-gui.cs"),
    ]);
    expect(r.stdout.toString()).not.toContain("error");
    expect(r.exitCode).toBe(0);
    expect(existsSync(out)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
