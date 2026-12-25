import type { Database } from "bun:sqlite";
import type { BrowserOwner } from "../../shared/browser.ts";

export interface SavedBrowserTab {
  id: string;
  url: string;
  title: string;
}

export const ownerColumns = (o: BrowserOwner): [taskId: string | null, crewId: string | null] => (o.kind === "task" ? [o.id, null] : [null, o.id]);

/** The reads. Every write is an op (`ops/browser-ops.ts`). */
export function makeBrowser(conn: Database) {
  return {
    tabsOf(owner: BrowserOwner): SavedBrowserTab[] {
      const read = (where: string, ...args: string[]) => conn.query<SavedBrowserTab, string[]>(`SELECT id, url, title FROM browser_tabs WHERE ${where} ORDER BY pos`).all(...args);
      if (owner.kind === "task") return read(`task_id = ?`, owner.id);
      return owner.id === null ? read(`task_id IS NULL AND crew_id IS NULL`) : read(`task_id IS NULL AND crew_id = ?`, owner.id);
    },
  };
}
