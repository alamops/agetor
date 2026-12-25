import { useSyncExternalStore } from "react";
import { api } from "./api.ts";

/** A choice between a few words, kept as a preference on the core and readable from anywhere in the app. `App.tsx` seeds it at launch. */
export interface StoredChoice<T extends string> {
  /** The stored preferences, read at launch. A choice made before they arrived stands. */
  seed(prefs: Record<string, string>): void;
  choose(next: T): void;
  get(): T;
  use(): T;
}

export function storedChoice<T extends string>(pref: string, values: readonly T[], standard: T): StoredChoice<T> {
  let current = standard;
  let chosen = false;
  const listeners = new Set<() => void>();
  const get = () => current;
  const set = (next: T) => {
    if (next === current) return;
    current = next;
    for (const fn of listeners) fn();
  };
  const subscribe = (fn: () => void) => {
    listeners.add(fn);
    return () => void listeners.delete(fn);
  };
  return {
    seed(prefs) {
      if (!chosen) set(values.find((v) => v === prefs[pref]) ?? standard);
    },
    choose(next) {
      chosen = true;
      set(next);
      // No automatic retry: a late replay of this choice could overwrite a newer one.
      void api.setPreference(pref, next, { retry: false }).catch(() => { /* stands until the next launch */ });
    },
    get,
    use: () => useSyncExternalStore(subscribe, get, get),
  };
}
