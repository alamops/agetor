import { useCallback, useEffect, useRef, useState } from "react";
import { sep } from "node:path";
import type { AgetorClient } from "../api-client.ts";
import { type Crew, EARLIER_TASKS_ID } from "../../shared/crew.ts";

/** The projects the dashboard goes through: without archived ones, and with Earlier tasks last, as in the app. */
export function openCrews(crews: readonly Crew[]): Crew[] {
  const last = (crew: Crew): number => Number(crew.id === EARLIER_TASKS_ID);
  return crews.filter((crew) => crew.archivedAt === null).sort((a, b) => last(a) - last(b));
}

/** The one to start with: the first that has the folder `agetor` was run in, else the first. */
export function crewForDir(crews: readonly Crew[], dir: string): Crew | undefined {
  const inside = (folder: string): boolean => dir === folder || dir.startsWith(folder.endsWith(sep) ? folder : folder + sep);
  return crews.find((crew) => crew.folders.some((f) => inside(f.path))) ?? crews[0];
}

/**
 * The projects, read again now and then and at once through `refresh`, which the
 * dashboard calls on a `crew` event. Null while they are not known, and for good
 * with a core from before 2.0: the dashboard then shows every task, as in 1.x.
 */
export function useCrews(client: AgetorClient, intervalMs = 10_000): { crews: Crew[] | null; refresh: () => void } {
  const [crews, setCrews] = useState<Crew[] | null>(null);
  const pollRef = useRef<() => void>(() => {});
  useEffect(() => {
    let alive = true;
    let inFlight = false;
    let again = false;
    const poll = async (): Promise<void> => {
      if (inFlight) {
        again = true;
        return;
      }
      inFlight = true;
      try {
        const next = openCrews(await client.listCrews());
        if (alive) setCrews(next);
      } catch {
        /* transient, or an older core: keep what there is */
      } finally {
        inFlight = false;
        if (again && alive) {
          again = false;
          void poll();
        }
      }
    };
    pollRef.current = () => void poll();
    void poll();
    const id = setInterval(() => void poll(), intervalMs);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [client, intervalMs]);
  return { crews, refresh: useCallback(() => pollRef.current(), []) };
}
