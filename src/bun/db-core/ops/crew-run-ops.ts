// How far the orchestrator of a v2 project goes by itself
// (docs/architecture/crew-lead.md#starting-tasks): what holds a start, the
// texts from outside it read, and Stop all.

import { randomUUID } from "node:crypto";
import { type Crew, type CrewAction, type CrewActionHold, type CrewActionInput, leadRests } from "../../../shared/crew.ts";
import type { GitAuthor } from "../../../shared/crew-git.ts";
import { worksOnOutside } from "../../../shared/crew-lead.ts";
import type { CrewHold } from "../../../shared/types.ts";
import { ACTION_COLUMNS, type ActionRow, toAction } from "../crews.ts";
import { type OutsideReason, OUTSIDE } from "../task-parsers.ts";
import { digestOf, saysOf } from "../connections.ts";
import { defineOp, type OpCtx } from "./define.ts";

/** What becomes of a task the orchestrator made. `user`: the project is set so that the user starts its tasks. `paused`: Stop all, or the
 *  orchestrator is off. */
export type StartVerdict = "start" | "user" | "paused" | CrewHold;

/** A text an orchestrator is about to read. */
export interface OutsideText {
  digest: string;
  label: string;
  url: string | null;
  taskId: string | null;
  authors?: GitAuthor[];
}

const hasOpen = ({ conn }: OpCtx, crewId: string): boolean =>
  conn.query(`SELECT 1 FROM crew_outside WHERE crew_id = ? AND trusted_at IS NULL LIMIT 1`).get(crewId) !== null;

/** What keeps its orchestrator from beginning work by itself. */
const holdOf = (crew: Crew, quotaLow: boolean): "starts" | "quota" | null =>
  crew.maxStarts !== null && crew.leadStarts >= crew.maxStarts ? "starts" : quotaLow ? "quota" : null;

const countStart = ({ conn }: OpCtx, crewId: string): void => void conn.run(`UPDATE crews SET lead_starts = lead_starts + 1 WHERE id = ?`, [crewId]);

/** Keep an action until the user decides. A newer one of its kind for the same task takes its place; in Git only the same one does. */
export function holdAction({ conn }: OpCtx, crewId: string, a: CrewActionInput, held: CrewActionHold): void {
  const now = Date.now();
  const args = JSON.stringify({
    text: a.text, step: a.step, decision: a.decision, next: a.next, seq: a.seq, ...(a.git ? { git: a.git } : {}), ...(a.comments ? { comments: a.comments } : {}),
  });
  conn.run(`UPDATE crew_actions SET closed_at = ? WHERE task_id = ? AND kind = ? AND closed_at IS NULL AND (kind <> 'git' OR args = ?)`, [now, a.taskId, a.kind, args]);
  conn.run(`INSERT INTO crew_actions (id, crew_id, task_id, kind, args, held, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`, [
    randomUUID(), crewId, a.taskId, a.kind, args, held, now,
  ]);
}

export const crewRunOps = {
  /**
   * Whether a task that nobody started may start now by itself. The answer is
   * kept on the task, and a start is counted. `quotaLow`: an account the task
   * would use has only the reserve left. `agents`: how many it uses, and `own`:
   * its steps were put together for it.
   */
  "crew.decideStart": defineOp({
    tx: true,
    run: (ctx, crewId: string, taskId: string, { quotaLow, agents, own }: { quotaLow: boolean; agents: number; own: boolean }): StartVerdict => {
      const { conn, modules } = ctx;
      const crew = modules.crews.get(crewId);
      // One the user moved to another project meanwhile is not this orchestrator's to start.
      if (!crew || crew.pausedAt !== null || leadRests(crew) || modules.tasks.get(taskId)?.crewId !== crewId) return "paused";
      const held: CrewHold | null =
        crew.outside.length > 0 ? "outside"
        : crew.autonomy === "propose" ? null
        : own && crew.customPipelines !== "allowed" ? "custom"
        : crew.maxAgents !== null && agents > crew.maxAgents ? "agents"
        : holdOf(crew, quotaLow);
      conn.run(`UPDATE tasks SET crew_held = ? WHERE id = ? AND crew_held IS NOT ?`, [held, taskId, held]);
      if (held) return held;
      if (crew.autonomy === "propose") return "user";
      countStart(ctx, crewId);
      return "start";
    },
  }),

  /**
   * Whether the orchestrator may do something with a task now. `wakes`: it
   * begins work that is not under way, so it counts as a start. `retries`: it
   * tries what failed or was stopped again.
   */
  "crew.decideAction": defineOp({
    tx: true,
    run: (ctx, crewId: string, taskId: string, { wakes, retries, quotaLow }: { wakes: boolean; retries: boolean; quotaLow: boolean }): "go" | "paused" | Exclude<CrewActionHold, "rounds" | "git" | "public"> => {
      const { conn, modules } = ctx;
      const crew = modules.crews.get(crewId);
      if (!crew || crew.pausedAt !== null || leadRests(crew)) return "paused";
      if (crew.outside.length > 0) return "outside";
      if (!wakes) return "go";
      if (crew.autonomy === "propose") return "user";
      const tried = conn.query<{ n: number }, [string]>(`SELECT crew_retries AS n FROM tasks WHERE id = ?`).get(taskId)?.n ?? 0;
      if (retries && crew.maxRetries !== null && tried >= crew.maxRetries) return "retries";
      const held = holdOf(crew, quotaLow);
      if (held) return held;
      countStart(ctx, crewId);
      if (retries) conn.run(`UPDATE tasks SET crew_retries = crew_retries + 1 WHERE id = ?`, [taskId]);
      return "go";
    },
  }),

  /** Keep an action until the user decides. */
  "crew.holdAction": defineOp({ tx: true, run: holdAction }),

  /** Take an action out of the waiting ones. Null when somebody did before, so it is never done twice. */
  "crew.closeAction": defineOp({
    tx: true,
    run: ({ conn }, crewId: string, id: string): CrewAction | null => {
      const row = conn
        .query<ActionRow, [string, string]>(
          `SELECT ${ACTION_COLUMNS} FROM crew_actions a JOIN tasks t ON t.id = a.task_id
            WHERE a.id = ? AND a.crew_id = ? AND a.closed_at IS NULL`,
        )
        .get(id, crewId);
      if (row) conn.run(`UPDATE crew_actions SET closed_at = ? WHERE id = ?`, [Date.now(), id]);
      return row ? toAction(row) : null;
    },
  }),

  /**
   * What a task writes from now on counts as text from outside. `itself`: it
   * read some. `lead`: its orchestrator sent it words while it had read some,
   * which is over when the user trusts all of that. A report of the task that
   * the user trusted before was about something else, so they are asked again.
   */
  "crew.workedOnOutside": defineOp({
    tx: true,
    run: ({ conn, modules }, taskId: string, because: OutsideReason): void => {
      const task = modules.tasks.get(taskId);
      if (!task) return;
      const did = worksOnOutside(task);
      if (!did) conn.run(`DELETE FROM crew_outside WHERE crew_id = ? AND task_id = ? AND trusted_at IS NOT NULL`, [task.crewId ?? null, taskId]);
      if (!did || because === "itself") conn.run(`UPDATE tasks SET crew_outside = ? WHERE id = ?`, [OUTSIDE[because], taskId]);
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
          `INSERT OR IGNORE INTO crew_outside (id, crew_id, digest, label, url, task_id, authors, read_at) SELECT ?, id, ?, ?, ?, ?, ?, ? FROM crews WHERE id = ?`,
          [randomUUID(), t.digest, t.label, t.url, t.taskId, JSON.stringify(t.authors ?? []), Date.now(), crewId],
        );
        open ||= conn.query(`SELECT 1 FROM crew_outside WHERE crew_id = ? AND digest = ? AND trusted_at IS NULL`).get(crewId, t.digest) !== null;
      }
      return open;
    },
  }),

  /** Remember that everything at `url` was written by people who can write to the repository, or whom the user trusts. */
  "crew.readInside": defineOp({
    tx: true,
    run: ({ conn }, crewId: string, t: Pick<OutsideText, "digest" | "label"> & { url: string }): void => {
      const now = Date.now();
      conn.run(
        `INSERT OR IGNORE INTO crew_outside (id, crew_id, digest, label, url, read_at, trusted_at) SELECT ?, id, ?, ?, ?, ?, ? FROM crews WHERE id = ?`,
        [randomUUID(), t.digest, t.label, t.url, now, now, crewId],
      );
    },
  }),

  /** Whether the user trusted this very text. */
  "crew.trustedText": defineOp({
    tx: false,
    run: ({ conn }, crewId: string, digest: string): boolean =>
      conn.query(`SELECT 1 FROM crew_outside WHERE crew_id = ? AND digest = ? AND trusted_at IS NOT NULL`).get(crewId, digest) !== null,
  }),

  /** Trust what some of the people whose texts wait write, now and later. Answers which of the waiting texts that settles. */
  "crew.trustAuthors": defineOp({
    tx: true,
    run: ({ conn, modules }, crewId: string, keys: string[]): string[] => {
      const crew = modules.crews.get(crewId);
      if (!crew) return [];
      const seen = [...crew.outside.flatMap((o) => o.authors), ...crew.actions.flatMap((a) => a.comments?.map((c) => c.by) ?? [])];
      const waiting = new Map(seen.flatMap((a) => (a.key ? [[a.key, a] as const] : [])));
      const trusted = new Map([...crew.trustedAuthors.map((a) => [a.key, a] as const), ...keys.flatMap((k) => (waiting.has(k) ? [[k, waiting.get(k)!] as const] : []))]);
      conn.run(`UPDATE crews SET trusted_authors = ? WHERE id = ?`, [JSON.stringify([...trusted.values()]), crewId]);
      return crew.outside.filter((o) => o.authors.length > 0 && o.authors.every((a) => trusted.has(a.key))).map((o) => o.id);
    },
  }),

  /** Whether the user trusted a text that stands at `url`, or it had no authors from outside when it was read. */
  "crew.trusted": defineOp({
    tx: false,
    run: ({ conn }, crewId: string, url: string): boolean =>
      conn.query(`SELECT 1 FROM crew_outside WHERE crew_id = ? AND url = ? AND trusted_at IS NOT NULL LIMIT 1`).get(crewId, url) !== null,
  }),

  /** Trust texts. With none left that isn't, the tasks count as trusted too that were made or written to because of them. One that read
   *  some itself doesn't: the user has not seen that, and is asked about its report. */
  "crew.trust": defineOp({
    tx: true,
    run: (ctx, crewId: string, ids: string[]): { trusted: number; open: boolean } => {
      const { conn } = ctx;
      let trusted = 0;
      for (const id of ids) {
        const row = conn
          .query<{ task_id: string | null; digest: string }, [number, string, string]>(
            `UPDATE crew_outside SET trusted_at = ? WHERE id = ? AND crew_id = ? AND trusted_at IS NULL RETURNING task_id, digest`,
          )
          .get(Date.now(), id, crewId);
        if (!row) continue;
        trusted += 1;
        if (row.task_id) conn.run(`UPDATE tasks SET crew_outside = 0 WHERE id = ? AND crew_id = ?`, [row.task_id, crewId]);
        // The same thing as the switch in the project's settings for that service.
        const service = ctx.modules.crews.get(crewId)?.connections.find((c) => digestOf(saysOf(c.connectionId)) === row.digest);
        if (service) conn.run(`UPDATE crew_connections SET trusted = 1 WHERE crew_id = ? AND connection_id = ?`, [crewId, service.connectionId]);
      }
      const open = hasOpen(ctx, crewId);
      if (trusted > 0 && !open) conn.run(`UPDATE tasks SET crew_outside = 0 WHERE crew_id = ? AND crew_outside = ?`, [crewId, OUTSIDE.lead]);
      return { trusted, open };
    },
  }),

  /** The user wrote to the orchestrator. From the command line that ends a Stop all, but the count of its starts goes on:
   *  an agent could have written it. Answers whether something changed. */
  "crew.userWrote": defineOp({
    tx: true,
    run: ({ conn }, crewId: string, inApp: boolean): boolean => {
      if (inApp) conn.run(`UPDATE tasks SET crew_retries = 0 WHERE crew_id = ? AND crew_retries > 0`, [crewId]);
      return conn.run(
        `UPDATE crews SET paused_at = NULL, lead_starts = CASE WHEN ? THEN 0 ELSE lead_starts END
          WHERE id = ? AND (paused_at IS NOT NULL OR (? AND lead_starts > 0))`,
        [inApp ? 1 : 0, crewId, inApp ? 1 : 0],
      ).changes > 0;
    },
  }),

  /** Stop all: nothing starts by itself until the user writes. An orchestrator that is off has nothing to pause. */
  "crew.pause": defineOp({
    tx: true,
    run: ({ conn }, crewId: string): void => {
      conn.run(`UPDATE crews SET paused_at = ? WHERE id = ? AND lead_off = 0 AND archived_at IS NULL`, [Date.now(), crewId]);
    },
  }),
};
