import { useEffect } from "react";
import { FIND_SHORTCUT_BLOCKING_LAYERS, isFindShortcut, PROJECT_CHAT_SELECTOR } from "./find-shortcut";
import { isMacPlatform } from "./platform";

/**
 * Cmd/Ctrl+F for the tasks on the project screen. `active` is false while a
 * task is open, which owns the chord. The chat takes it from within, and so
 * does any layer above. In a terminal it is the shell's.
 */
export function useFindTasks(active: boolean, find: () => void): void {
  useEffect(() => {
    if (!active) return;
    const isMac = isMacPlatform();
    const onKey = (e: KeyboardEvent) => {
      if (!isFindShortcut(e, isMac) || document.querySelector(FIND_SHORTCUT_BLOCKING_LAYERS)) return;
      if ((e.target as Element | null)?.closest?.(`${PROJECT_CHAT_SELECTOR}, .xterm`)) return;
      e.preventDefault();
      find();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [active, find]);
}
