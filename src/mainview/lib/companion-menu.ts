import { isMacPlatform } from "./platform.ts";

/** Where a native item of the Companion is: the Mac's menu bar, or the menu of the tray icon on Windows and Linux (`src/bun/app-menu.ts`). */
export function companionMenu(item: string, mac: boolean = isMacPlatform()): string {
  return mac ? `the menu bar: Agetor › ${item}` : `the menu of the Agetor icon in the system tray: ${item}`;
}
