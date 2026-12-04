/**
 * The left navigation's tabs and the remembered one
 * (docs/architecture/home-page.md).
 *
 * localStorage, like the other layout chrome (`panel-collapse.ts`): it must
 * resolve synchronously in the first render, or the app would paint one page
 * and snap to another. Every access is wrapped, since storage throws under
 * some privacy settings; a failure falls back to Home.
 */

export type NavTab = "home" | "chat" | "tasks" | "kanban";

export const NAV_TABS: readonly NavTab[] = ["home", "chat", "tasks", "kanban"];

/** Storage key for the last tab the user opened. e2e seeds it to "kanban". */
export const NAV_TAB_KEY = "agetor:navTab";

/** The tab a first launch (or unreadable storage) opens. */
export const DEFAULT_NAV_TAB: NavTab = "home";

type TabStorage = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): TabStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function isNavTab(value: unknown): value is NavTab {
  return typeof value === "string" && (NAV_TABS as readonly string[]).includes(value);
}

export function readNavTab(storage: TabStorage | null = defaultStorage()): NavTab {
  if (!storage) return DEFAULT_NAV_TAB;
  try {
    const stored = storage.getItem(NAV_TAB_KEY);
    return isNavTab(stored) ? stored : DEFAULT_NAV_TAB;
  } catch {
    return DEFAULT_NAV_TAB;
  }
}

export function writeNavTab(tab: NavTab, storage: TabStorage | null = defaultStorage()): void {
  if (!storage) return;
  try {
    storage.setItem(NAV_TAB_KEY, tab);
  } catch {
    /* quota / disabled storage: the tab just isn't remembered */
  }
}
