/**
 * "Show in Finder" for every platform: select `p` in the system file manager.
 *
 *   macOS    open -R <p>
 *   Windows  explorer.exe /select,<p>
 *   Linux    the freedesktop FileManager1 D-Bus call (Nautilus, Dolphin, Nemo, Caja and Thunar
 *            answer it and select the item), through `gdbus`; when that fails or `gdbus` is
 *            missing, `xdg-open` on the parent folder, which opens it without a selection.
 *
 * The argv builders are pure so each platform's command is testable on any host
 * (`reveal-path.test.ts`). `revealPath` is the fire-and-forget spawner the
 * desktop core wires into `ApiNative.revealPath`.
 */

import path from "node:path";
import { pathToFileURL } from "node:url";
import { coreSpawn } from "./core-spawn.ts";

/** The `gdbus` call that asks the file manager to show and select `p`. */
export function linuxShowItemsArgv(gdbus: string, p: string): string[] {
  // GVariant text: an array of one string, then the startup id. `pathToFileURL`
  // leaves `'` and `\` as they are, so they are percent-encoded here too: the
  // URL then holds nothing that could end the GVariant string.
  const uri = pathToFileURL(p).href.replace(/'/g, "%27").replace(/\\/g, "%5C");
  return [
    gdbus,
    "call",
    "--session",
    "--dest",
    "org.freedesktop.FileManager1",
    "--object-path",
    "/org/freedesktop/FileManager1",
    "--method",
    "org.freedesktop.FileManager1.ShowItems",
    `['${uri}']`,
    "",
  ];
}

/** Opens the folder that holds `p` (no selection): the Linux fallback. */
export function linuxOpenParentArgv(xdgOpen: string, p: string): string[] {
  return [xdgOpen, path.dirname(p)];
}

const QUIET = { stdin: "ignore", stdout: "ignore", stderr: "ignore" } as const;

/**
 * Select `p` in the file manager. Best-effort: true when a command was
 * started. `p` must be absolute (a leading `-` must never reach a launcher as
 * a flag), which callers already check; this checks again.
 */
export function revealPath(p: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!path.isAbsolute(p)) return false;
  try {
    if (platform === "win32") {
      coreSpawn(["explorer.exe", `/select,${p}`], QUIET);
      return true;
    }
    if (platform === "darwin") {
      coreSpawn(["open", "-R", p], QUIET);
      return true;
    }
    const xdgOpen = Bun.which("xdg-open");
    // Whether xdg-open started. Also called from a promise callback, so it never throws.
    const openParent = (): boolean => {
      if (!xdgOpen) return false;
      try {
        coreSpawn(linuxOpenParentArgv(xdgOpen, p), QUIET);
        return true;
      } catch {
        return false;
      }
    };
    const gdbus = Bun.which("gdbus");
    if (!gdbus) return openParent();
    const call = coreSpawn(linuxShowItemsArgv(gdbus, p), QUIET);
    // A desktop with no FileManager1 service answers with an error at once.
    void call.exited.then(
      (code) => {
        if (code !== 0) openParent();
      },
      () => openParent(),
    );
    return true;
  } catch {
    return false;
  }
}
