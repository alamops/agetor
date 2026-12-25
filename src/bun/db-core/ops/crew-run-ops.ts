// How far the orchestrator of a v2 project goes by itself
// (docs/architecture/crew-lead.md#starting-tasks): what holds a start, the
// texts from outside it read, and Stop all.

import { randomUUID } from "node:crypto";
import type { CrewHold } from "../../../shared/types.ts";
import { defineOp, type OpCtx } from "./define.ts";

/** What becomes of a task the orchestrator made. `user`: the project is set so that the user starts its tasks. */
export type StartVerdict = "start" | "user" | "paused" | CrewHold;

/** A text an orchestrator is about to read. */
export interface OutsideText {
  digest: string;
  label: string;
  url: string | null;
  taskId: string | null;
}

const hasOpen = ({ conn }: OpCtx, crewId: string): boolean =>
  conn.query(`SELECT 1 FROM crew_outside WHERE crew_id = ? AND trusted_at IS NULL LIMIT 1`).get(crewId) !== null;

export const crewRunOps = {
  /**
   * Whether a task that nobody started may start now by itself. The answer is
   * kept on the task, and a start is counted. `quotaLow`: an account the task
   * would use has only the reserve left.
   */
  "crew.decideStart": defineOp({
    tx: true,
    run: (ctx, crewId: string, taskId: string, quotaLow: boolean): StartVerdict => {
      const { conn, modules } = ctx;
      const crew = modules.crews.get(crewId);
      if (!crew || crew.pausedAt !== null) return "paused";
      const held: CrewHold | null = crew.outside.length > 0 ? "outside"
        : crew.autonomy === "propose" ? null
        : crew.maxStarts !== null && crew.leadStarts >= crew.maxStarts ? "starts"
        : quotaLow ? "quota"
        : null;
      conn.run(`UPDATE tasks SET crew_held = ? WHERE id = ? AND crew_held IS NOT ?`, [held, taskId, held]);
      if (held) return held;
      if (crew.autonomy === "propose") return "user";
      conn.run(`UPDATE crews SET lead_starts = lead_starts + 1 WHERE id = ?`, [crewId]);
      return "start";
    },
  }),

  /** Tasks the orchestrator made that nobody started and that one of `holds` keeps, oldest first. */
  "crew.heldTasks": defineOp({
    tx: false,
    run: ({ conn }, crewId: string, holds: CrewHold[]): string[] =>
      conn
        .query<{ id: string }, string[]>(
          `SELECT id FROM tasks WHERE crew_id = ? AND crew_reason IS NOT NULL AND "column" = 'backlog' AND archived_at IS NULL
             AND crew_held IN (${holds.map(() => "?").join(", ")}) ORDER BY created_at, id`,
        )
        .all(crewId, ...holds)
        .map((r) => r.id),
  }),

  /** Note texts before the orchestrator gets them. Answers whether one of them is not trusted. */
  "crew.readOutside": defineOp({
    tx: true,
    run: ({ conn }, crewId: string, texts: OutsideText[]): boolean => {
      let open = false;
      for (const t of texts) {
        conn.run(
          `INSERT OR IGNORE INTO crew_outside (id, crew_id, digest, label, url, task_id, read_at) SELECT ?, id, ?, ?, ?, ?, ? FROM crews WHERE id = ?`,
          [randomUUID(), t.digest, t.label, t.url, t.taskId, Date.now(), crewId],
        );
        open ||= conn.query(`SELECT 1 FROM crew_outside WHERE crew_id = ? AND digest = ? AND trusted_at IS NULL`).get(crewId, t.digest) !== null;
      }
      return open;
    },
  }),

  /** Whether the user trusted a text that stands at `url`. */
  "crew.trusted": defineOp({
    tx: false,
    run: ({ conn }, crewId: string, url: string): boolean =>
      conn.query(`SELECT 1 FROM crew_outside WHERE crew_id = ? AND url = ? AND trusted_at IS NOT NULL LIMIT 1`).get(crewId, url) !== null,
  }),

  /** Trust texts. With none left that isn't, what the orchestrator started because of them counts as trusted too. */
  "crew.trust": defineOp({
    tx: true,
    run: (ctx, crewId: string, ids: string[]): { trusted: number; open: boolean } => {
      const { conn } = ctx;
      let trusted = 0;
      for (const id of ids) {
        const row = conn
          .query<{ task_id: string | null }, [number, string, string]>(
            `UPDATE crew_outside SET trusted_at = ? WHERE id = ? AND crew_id = ? AND trusted_at IS NULL RETURNING task_id`,
          )
          .get(Date.now(), id, crewId);
        if (!row) continue;
        trusted += 1;
        if (row.task_id) conn.run(`UPDATE tasks SET crew_outside = 0 WHERE id = ? AND crew_id = ?`, [row.task_id, crewId]);
      }
      const open = hasOpen(ctx, crewId);
      if (trusted > 0 && !open) conn.run(`UPDATE tasks SET crew_outside = 0 WHERE crew_id = ? AND crew_reason IS NOT NULL AND crew_outside = 1`, [crewId]);
      return { trusted, open };
    },
  }),

  /** The user wrote to the orchestrator. From the command line that ends a Stop all, but the count of its starts goes on:
   *  an agent could have written it. Answers whether something changed. */
  "crew.userWrote": defineOp({
    tx: true,
    run: ({ conn }, crewId: string, inApp: boolean): boolean =>
      conn.run(
        `UPDATE crews SET paused_at = NULL, lead_starts = CASE WHEN ? THEN 0 ELSE lead_starts END
          WHERE id = ? AND (paused_at IS NOT NULL OR (? AND lead_starts > 0))`,
        [inApp ? 1 : 0, crewId, inApp ? 1 : 0],
      ).changes > 0,
  }),

  /** Stop all: nothing starts by itself until the user writes. An orchestrator that is off has nothing to pause. */
  "crew.pause": defineOp({
    tx: true,
    run: ({ conn }, crewId: string): void => {
      conn.run(`UPDATE crews SET paused_at = ? WHERE id = ? AND lead_off = 0 AND archived_at IS NULL`, [Date.now(), crewId]);
    },
  }),
};
