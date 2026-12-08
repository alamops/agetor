import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildWindowsCaptureArgv, runCaptureHelperPath } from "./capture-command.ts";

const onWindows = process.platform === "win32";

describe("capture-command", () => {
  test("the Windows argv puts the terminator immediately before the child argv", () => {
    const argv = buildWindowsCaptureArgv({
      argv: [process.execPath, "-e", "console.log(1)"],
      stdoutPath: "out.log",
      stderrPath: "out.log",
      stdinPath: "in.txt",
      exitCodePath: "exit.txt",
      envFile: "env.txt",
      unset: ["A"],
      stripClassicTokens: ["B"],
    });
    const dash = argv.indexOf("--");
    expect(dash).toBeGreaterThan(0);
    expect(argv.slice(dash + 1)).toEqual([process.execPath, "-e", "console.log(1)"]);
    expect(argv).toContain("--stdout");
    expect(argv).toContain("--unset");
    expect(argv).toContain("--strip-classic-token");
    expect(runCaptureHelperPath()).toContain("run-capture");
  });

  test.skipIf(!onWindows)("run-capture redirects stdio, loads env and writes the exit code", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "agetor-capture-"));
    const out = path.join(dir, "out.log");
    const exitPath = path.join(dir, "exit.txt");
    const envFile = path.join(dir, "env.txt");
    writeFileSync(envFile, "export HELLO='windows value'\n");
    const proc = Bun.spawn([
      process.execPath,
      runCaptureHelperPath(),
      "--stdout", out,
      "--stderr", out,
      "--exit-code", exitPath,
      "--env-file", envFile,
      "--unset", "REMOVE_ME",
      "--",
      process.execPath, "-e", "process.stdout.write(process.env.HELLO ?? 'missing')",
    ], { stdout: "pipe", stderr: "pipe" });
    expect(await proc.exited).toBe(0);
    expect(readFileSync(out, "utf8")).toBe("windows value");
    expect(readFileSync(exitPath, "utf8")).toBe("0");
    expect(existsSync(envFile)).toBe(false);
  });
});
