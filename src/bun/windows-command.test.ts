import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  directWindowsArgv,
  parseWindowsCodexMsixRegistryOutput,
  resolveCmdShim,
} from "./windows-command.ts";

const onWindows = process.platform === "win32";

describe.skipIf(!onWindows)("Windows .cmd shim resolution", () => {
  test("an npm shim resolves to node + its JS entry, not cmd.exe", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "agetor-shim-npm-"));
    const js = path.join(dir, "package", "cli.js");
    mkdirSync(path.dirname(js), { recursive: true });
    writeFileSync(js, "console.log('ok')\n");
    const shim = path.join(dir, "tool.cmd");
    writeFileSync(
      shim,
      [
        "@ECHO off",
        "GOTO start",
        ":find_dp0",
        "SET dp0=%~dp0",
        "EXIT /b",
        ":start",
        "SETLOCAL",
        "CALL :find_dp0",
        'IF EXIST "%dp0%\\node.exe" (',
        '  SET "_prog=%dp0%\\node.exe"',
        ") ELSE (",
        '  SET "_prog=node"',
        "  SET PATHEXT=%PATHEXT:;.JS;=;%",
        ")",
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\package\\cli.js" %*',
        "",
      ].join("\r\n"),
    );
    const resolved = resolveCmdShim(shim);
    expect(resolved).not.toBeNull();
    expect(resolved![0]).toMatch(/node(?:\.exe)?$/i);
    expect(resolved![1]).toBe(js);
    expect(directWindowsArgv([shim, 'a "quoted" arg', "50% & ^"]).slice(2)).toEqual([
      'a "quoted" arg',
      "50% & ^",
    ]);
  });

  test("an .exe-targeting shim resolves to the exe", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "agetor-shim-exe-"));
    const exe = path.join(dir, "tool.exe");
    writeFileSync(exe, "");
    const shim = path.join(dir, "tool.cmd");
    writeFileSync(shim, `@echo off\r\n"%dp0%\\tool.exe" %*\r\n`);
    expect(resolveCmdShim(shim)).toEqual([exe]);
  });

  test("a non-shim argv is returned unchanged", () => {
    expect(directWindowsArgv(["git", "status"])).toEqual(["git", "status"]);
    expect(resolveCmdShim("C:\\Windows\\System32\\cmd.exe")).toBeNull();
  });
});

describe("parseWindowsCodexMsixRegistryOutput", () => {
  test("extracts OpenAI.Codex MSIX codex.exe paths sorted newest version first", () => {
    const sample = [
      "",
      "HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\Other.App_1.0.0_x64__abc",
      "    PackageRootFolder    REG_SZ    C:\\Program Files\\WindowsApps\\Other.App_1.0.0_x64__abc",
      "",
      "HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\OpenAI.Codex_26.1000.1.0_x64__2p2nqsd0c76g0",
      "    PackageRootFolder    REG_SZ    C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1000.1.0_x64__2p2nqsd0c76g0",
      "",
      "HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\OpenAI.Codex_26.1218.5643.0_x64__2p2nqsd0c76g0",
      "    PackageRootFolder    REG_SZ    C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1218.5643.0_x64__2p2nqsd0c76g0",
    ].join("\r\n");

    expect(parseWindowsCodexMsixRegistryOutput(sample)).toEqual([
      "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1218.5643.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe",
      "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1000.1.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe",
    ]);
  });
});
