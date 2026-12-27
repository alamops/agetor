// Agetor's own browser: its open tabs and its profiles (docs/architecture/browser.md).

import { randomUUID } from "node:crypto";
import { BROWSER_LIMITS, type BrowserAgentUse, type BrowserColor, type BrowserOwner, type BrowserProfile, type BrowserProfilePatch, MAIN_PROFILE } from "../../../shared/browser.ts";
import { MAX_PINNED, type PinnedComment } from "../../../shared/page-comment.ts";
import { ownerColumns, type SavedBrowserTab } from "../browser.ts";
import { defineOp, type OpCtx } from "./define.ts";

export type BrowserProfileResult = { ok: true; profile: BrowserProfile } | { ok: false; code: "not-found" | "name-taken" | "full"; error: string };

const NOT_FOUND: BrowserProfileResult = { ok: false, code: "not-found", error: "not found" };

function taken({ conn }: OpCtx, name: string, id: string | null): BrowserProfileResult | null {
  const holder = conn.query<{ id: string }, [string]>(`SELECT id FROM browser_profiles WHERE name_key = ?`).get(name.toLowerCase());
  return holder && holder.id !== id ? { ok: false, code: "name-taken", error: `there is a profile called "${name}" already` } : null;
}

const forgetGrants = ({ conn }: OpCtx, profile: string): void => void conn.run(`DELETE FROM browser_grants WHERE profile_id = ?`, [profile]);

export const browserOps = {
  /** Keep exactly these tabs of an owner, in this order. False when the owner is gone. */
  "browser.saveTabs": defineOp({
    tx: true,
    run: ({ conn }, owner: BrowserOwner, tabs: SavedBrowserTab[]): boolean => {
      const [taskId, crewId] = ownerColumns(owner);
      if (owner.id !== null && !conn.query(`SELECT 1 FROM ${owner.kind === "task" ? "tasks" : "crews"} WHERE id = ?`).get(owner.id)) return false;
      conn.run(`DELETE FROM browser_tabs WHERE task_id IS ? AND crew_id IS ?`, [taskId, crewId]);
      for (const [pos, tab] of tabs.entries()) {
        conn.run(`INSERT INTO browser_tabs (id, task_id, crew_id, url, title, profile_id, device, pos) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [tab.id, taskId, crewId, tab.url, tab.title.slice(0, 500), tab.profile, tab.device && JSON.stringify(tab.device), pos]);
      }
      return true;
    },
  }),

  "browser.addProfile": defineOp({
    tx: true,
    run: (ctx, name: string, color: BrowserColor, agents: BrowserAgentUse = "ask"): BrowserProfileResult => {
      const refused = taken(ctx, name, null);
      if (refused) return refused;
      if (ctx.modules.browser.profiles().length >= BROWSER_LIMITS.profiles) return { ok: false, code: "full", error: `there can be ${BROWSER_LIMITS.profiles} profiles` };
      const profile: BrowserProfile = { id: randomUUID(), name, color, agents };
      ctx.conn.run(`INSERT INTO browser_profiles (id, name, name_key, color, agents, created_at) VALUES (?, ?, ?, ?, ?, ?)`, [profile.id, name, name.toLowerCase(), color, agents, Date.now()]);
      return { ok: true, profile };
    },
  }),

  "browser.updateProfile": defineOp({
    tx: true,
    run: (ctx, id: string, patch: BrowserProfilePatch): BrowserProfileResult => {
      const current = ctx.modules.browser.profiles().find((p) => p.id === id);
      if (!current) return NOT_FOUND;
      const profile = { ...current, ...patch };
      const refused = taken(ctx, profile.name, id);
      if (refused) return refused;
      ctx.conn.run(`UPDATE browser_profiles SET name = ?, name_key = ?, color = ?, agents = ? WHERE id = ?`, [profile.name, profile.name.toLowerCase(), profile.color, profile.agents, id]);
      if (profile.agents === "never") forgetGrants(ctx, id);
      return { ok: true, profile };
    },
  }),

  /** The agents of this task may work with a profile from now on. */
  "browser.grant": defineOp({
    tx: true,
    run: ({ conn }, taskId: string, profile: string): void =>
      void conn.run(`INSERT OR IGNORE INTO browser_grants (task_id, profile_id) SELECT t.id, p.id FROM tasks t, browser_profiles p WHERE t.id = ? AND p.id = ?`, [taskId, profile]),
  }),

  /** Tasks that were let in ask again: the user signed out, and who signs in next may be somebody else. */
  "browser.forgetGrants": defineOp({ tx: true, run: forgetGrants }),

  /** Null when the task is gone, or its writer has too many that nobody took. */
  "browser.pinComment": defineOp({
    tx: true,
    run: ({ conn }, taskId: string, byTaskId: string, c: Omit<PinnedComment, "id">): string | null => {
      const open = conn.query<{ n: number }, [string, string]>(`SELECT count(*) AS n FROM page_comments WHERE task_id = ? AND by_task_id = ? AND taken_by IS NULL`).get(taskId, byTaskId)!.n;
      if (open >= MAX_PINNED || !conn.query(`SELECT 1 FROM tasks WHERE id = ?`).get(taskId)) return null;
      const id = randomUUID();
      conn.run(`INSERT INTO page_comments (id, task_id, by_task_id, by_name, place, selector, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [id, taskId, byTaskId, c.by, JSON.stringify(c.place), c.selector, c.text, Date.now()]);
      return id;
    },
  }),

  /** They are in what this step was sent. */
  "browser.takeComments": defineOp({
    tx: true,
    run: ({ conn }, ids: string[], stepTaskId: string): void => {
      for (const id of ids) conn.run(`UPDATE page_comments SET taken_by = ? WHERE id = ?`, [stepTaskId, id]);
    },
  }),

  "browser.unpinComment": defineOp({
    tx: true,
    run: ({ conn }, taskId: string, id: string): boolean => conn.run(`DELETE FROM page_comments WHERE id = ? AND task_id = ?`, [id, taskId]).changes > 0,
  }),

  /** Its tabs and the projects it was the default of go on with Main. Gives those projects, or null when there is no such profile. */
  "browser.removeProfile": defineOp({
    tx: true,
    run: ({ conn }, id: string): string[] | null => {
      if (id === MAIN_PROFILE || conn.run(`DELETE FROM browser_profiles WHERE id = ?`, [id]).changes === 0) return null;
      conn.run(`UPDATE browser_tabs SET profile_id = ? WHERE profile_id = ?`, [MAIN_PROFILE, id]);
      return conn.query<{ id: string }, [number, string]>(`UPDATE crews SET browser_profile = NULL, updated_at = ? WHERE browser_profile = ? RETURNING id`).all(Date.now(), id).map((c) => c.id);
    },
  }),
};
