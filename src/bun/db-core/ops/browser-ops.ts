// The open tabs of Agetor's own browser (docs/architecture/browser.md#tabs).

import type { BrowserOwner } from "../../../shared/browser.ts";
import { ownerColumns, type SavedBrowserTab } from "../browser.ts";
import { defineOp } from "./define.ts";

export const browserOps = {
  /** Keep exactly these tabs of an owner, in this order. False when the owner is gone. */
  "browser.saveTabs": defineOp({
    tx: true,
    run: ({ conn }, owner: BrowserOwner, tabs: SavedBrowserTab[]): boolean => {
      const [taskId, crewId] = ownerColumns(owner);
      if (owner.id !== null && !conn.query(`SELECT 1 FROM ${owner.kind === "task" ? "tasks" : "crews"} WHERE id = ?`).get(owner.id)) return false;
      conn.run(`DELETE FROM browser_tabs WHERE task_id IS ? AND crew_id IS ?`, [taskId, crewId]);
      for (const [pos, tab] of tabs.entries()) {
        conn.run(`INSERT INTO browser_tabs (id, task_id, crew_id, url, title, pos) VALUES (?, ?, ?, ?, ?, ?)`, [tab.id, taskId, crewId, tab.url, tab.title.slice(0, 500), pos]);
      }
      return true;
    },
  }),
};
