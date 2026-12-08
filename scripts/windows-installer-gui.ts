/**
 * GUI wrapper for Electrobun's Windows self-extractor.
 *
 * Electrobun's extractor is a console-subsystem Bun binary: double-clicking it
 * opens a terminal and it exits after installing, without launching the app.
 * This wrapper is compiled with `--windows-hide-console`, runs the real
 * extractor hidden, then starts the installed GUI launcher.
 *
 * Layout it expects (produced by scripts/build-windows.ts):
 *   Agetor-Setup.exe                      <- this wrapper
 *   .installer/Agetor-Setup-console.exe   <- the real extractor
 *   .installer/Agetor-Setup.tar.zst
 *   .installer/Agetor-Setup.metadata.json
 */
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

const here = path.dirname(process.execPath);
const metaPath = path.join(here, ".installer", "Agetor-Setup.metadata.json");

interface Metadata {
  identifier: string;
  name: string;
  channel: string;
}

function readMetadata(): Metadata {
  const raw = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<Metadata>;
  if (!raw.identifier || !raw.channel) throw new Error("installer metadata is missing identifier/channel");
  return { identifier: raw.identifier, name: raw.name ?? "Agetor", channel: raw.channel };
}

/** A hardlink avoids copying the ~34 MB archive when TEMP is on the same volume. */
function linkOrCopy(src: string, dest: string): void {
  try {
    linkSync(src, dest);
  } catch {
    copyFileSync(src, dest);
  }
}

function showError(message: string): void {
  const log = path.join(tmpdir(), `agetor-setup-error-${Date.now()}.log`);
  try {
    writeFileSync(log, `${message}\n`);
  } catch {
    /* best effort */
  }
  const shown = `${message}\n\nDetails: ${log}`;
  const psString = `'${shown.replace(/'/g, "''")}'`;
  try {
    Bun.spawnSync(
      [
        "powershell.exe",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Add-Type -AssemblyName PresentationFramework; [System.Windows.MessageBox]::Show(${psString}, 'Agetor setup') | Out-Null`,
      ],
      { windowsHide: true, stdio: ["ignore", "ignore", "ignore"] },
    );
  } catch {
    /* no UI: the log remains */
  }
}

async function main(): Promise<void> {
  let meta: Metadata;
  try {
    meta = readMetadata();
  } catch (e) {
    showError(`Could not read the installer metadata (${e instanceof Error ? e.message : String(e)}).`);
    process.exit(1);
  }

  const inner = path.join(here, ".installer", "Agetor-Setup-console.exe");
  const archive = path.join(here, ".installer", "Agetor-Setup.tar.zst");
  if (!existsSync(inner) || !existsSync(archive)) {
    showError("The installer is incomplete: missing .installer/Agetor-Setup-console.exe or the archive.");
    process.exit(1);
  }

  const work = mkdtempSync(path.join(tmpdir(), "agetor-setup-"));
  try {
    linkOrCopy(inner, path.join(work, "Agetor-Setup.exe"));
    mkdirSync(path.join(work, ".installer"), { recursive: true });
    linkOrCopy(archive, path.join(work, ".installer", "Agetor-Setup.tar.zst"));
    copyFileSync(metaPath, path.join(work, ".installer", "Agetor-Setup.metadata.json"));

    const proc = Bun.spawn([path.join(work, "Agetor-Setup.exe")], {
      cwd: work,
      stdio: ["ignore", "ignore", "ignore"],
      windowsHide: true,
    });
    const code = await proc.exited;
    if (code !== 0) {
      showError(`The installer exited with code ${code}.`);
      process.exit(1);
    }
  } catch (e) {
    showError(`The installer failed: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  } finally {
    try {
      rmSync(work, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }

  const localAppData = process.env.LOCALAPPDATA || path.join(homedir(), "AppData", "Local");
  const launcher = path.join(localAppData, meta.identifier, meta.channel, "app", "bin", "launcher.exe");
  if (!existsSync(launcher)) {
    showError(`Agetor installed, but the launcher was not found at:\n${launcher}`);
    process.exit(1);
  }
  const child = Bun.spawn([launcher], {
    cwd: path.dirname(launcher),
    stdio: ["ignore", "ignore", "ignore"],
    windowsHide: false,
    detached: true,
  });
  (child as { unref?: () => void }).unref?.();
  process.exit(0);
}

void main();
