import type { Database } from "bun:sqlite";
import { type BrowserOwner, type BrowserProfile, MAIN_PROFILE } from "../../shared/browser.ts";
import type { PageCommentPlace, PinnedComment } from "../../shared/page-comment.ts";

export interface SavedBrowserTab {
  id: string;
  url: string;
  title: string;
  profile: string;
}

export interface SavedPageComment extends PinnedComment {
  /** The step or helper that wrote it. */
  byTaskId: string;
  takenBy: string | null;
}

export const ownerColumns = (o: BrowserOwner): [taskId: string | null, crewId: string | null] => (o.kind === "task" ? [o.id, null] : [null, o.id]);

/** The reads. Every write is an op (`ops/browser-ops.ts`). */
export function makeBrowser(conn: Database) {
  return {
    tabsOf(owner: BrowserOwner): SavedBrowserTab[] {
      const read = (where: string, ...args: string[]) => conn.query<SavedBrowserTab, string[]>(`SELECT id, url, title, profile_id AS profile FROM browser_tabs WHERE ${where} ORDER BY pos`).all(...args);
      if (owner.kind === "task") return read(`task_id = ?`, owner.id);
      return owner.id === null ? read(`task_id IS NULL AND crew_id IS NULL`) : read(`task_id IS NULL AND crew_id = ?`, owner.id);
    },
    /** Main first, then by age. */
    profiles(): BrowserProfile[] {
      return conn.query<BrowserProfile, []>(`SELECT id, name, color, agents FROM browser_profiles ORDER BY created_at, rowid`).all();
    },
    /** Whether the user let the agents of a task work with a profile. */
    isGranted(taskId: string, profile: string): boolean {
      return conn.query(`SELECT 1 FROM browser_grants WHERE task_id = ? AND profile_id = ?`).get(taskId, profile) !== null;
    },
    /** What agents pinned on the pages of a task since then, the oldest first. */
    commentsOf(taskId: string, since: number): SavedPageComment[] {
      return conn
        .query<Omit<SavedPageComment, "place"> & { place: string }, [string, number]>(
          `SELECT id, by_name AS "by", body AS text, place, selector, by_task_id AS byTaskId, taken_by AS takenBy FROM page_comments WHERE task_id = ? AND created_at >= ? ORDER BY created_at, rowid`,
        )
        .all(taskId, since)
        .map((c) => ({ ...c, place: JSON.parse(c.place) as PageCommentPlace }));
    },
    /** What a new tab of this owner starts with: a task follows its project. */
    standardOf(owner: BrowserOwner): string {
      const crew = owner.kind === "crew" ? `SELECT browser_profile AS p FROM crews WHERE id = ?` : `SELECT c.browser_profile AS p FROM tasks t JOIN crews c ON c.id = t.crew_id WHERE t.id = ?`;
      return (owner.id !== null && conn.query<{ p: string | null }, [string]>(crew).get(owner.id)?.p) || MAIN_PROFILE;
    },
  };
}
