// What the orchestrator of a v2 project is owed and has asked
// (docs/architecture/crew-lead.md): the events it has to be told, and its
// questions to the user.
//
// An event moves  saved ──claimNews──▶ in a batch ──settleNews──▶ delivered
//                   ▲                      │
//                   └──────settleNews──────┘ (the message never arrived)

import { createHash } from "node:crypto";
import type { AskQuestion } from "../../interactions.ts";
import type { CrewAsk, CrewAskAnswer, CrewNewsInput } from "../crews.ts";
import { defineOp, type OpCtx } from "./define.ts";

const placeholders = (ids: readonly unknown[]): string => ids.map(() => "?").join(", ");

/** Save an event once. False when it was there already, or its project is gone. */
export function saveNews({ conn }: OpCtx, news: CrewNewsInput, delivered = false): boolean {
  const now = Date.now();
  return conn.run(
    `INSERT OR IGNORE INTO crew_events (crew_id, key, kind, task_id, payload, created_at, delivered_at)
     SELECT id, ?, ?, ?, ?, ?, ? FROM crews WHERE id = ?`,
    [news.key, news.kind, news.taskId, JSON.stringify(news.payload), now, delivered ? now : null, news.crewId],
  ).changes > 0;
}

export const crewLeadOps = {
  /** Save what happened. Answers the crews that are owed something new.
   *  `delivered`: known, but not to be told. */
  "crew.saveNews": defineOp({
    tx: true,
    run: (ctx, news: CrewNewsInput[], delivered?: boolean): string[] =>
      [...new Set(news.filter((n) => saveNews(ctx, n, delivered)).map((n) => n.crewId))],
  }),

  /** Save what the agent of a task writes to the orchestrator: the same words once in a run, and at most `max` times. */
  "crew.saveTaskMessage": defineOp({
    tx: true,
    run: (ctx, m: { crewId: string; taskId: string; runId: string; step: string | null; text: string }, max: number): "saved" | "known" | "many" => {
      const start = `message:${m.runId}:`;
      const key = `${start}${createHash("sha256").update(m.text).digest("hex").slice(0, 32)}`;
      const keys = ctx.conn.query<{ key: string }, [string, string]>(`SELECT key FROM crew_events WHERE key >= ? AND key < ?`).all(start, `message:${m.runId};`).map((r) => r.key);
      if (keys.includes(key)) return "known";
      if (keys.length >= max) return "many";
      saveNews(ctx, { crewId: m.crewId, taskId: m.taskId, key, kind: "message", payload: { step: m.step, text: m.text } });
      return "saved";
    },
  }),

  /** Put events in the message `batch`. Only ones that are in none. */
  "crew.claimNews": defineOp({
    tx: true,
    run: ({ conn }, ids: number[], batch: string): void => {
      conn.run(`UPDATE crew_events SET batch = ? WHERE delivered_at IS NULL AND batch IS NULL AND id IN (${placeholders(ids)})`, [batch, ...ids]);
    },
  }),

  /** The message `batch` arrived, or never will: then its events wait for the next one. */
  "crew.settleNews": defineOp({
    tx: true,
    run: ({ conn }, batch: string, arrived: boolean): void => {
      if (arrived) conn.run(`UPDATE crew_events SET delivered_at = ? WHERE batch = ? AND delivered_at IS NULL`, [Date.now(), batch]);
      else conn.run(`UPDATE crew_events SET batch = NULL WHERE batch = ? AND delivered_at IS NULL`, [batch]);
    },
  }),

  /** These need no telling any more. */
  "crew.dropNews": defineOp({
    tx: true,
    run: ({ conn }, ids: number[]): void => {
      conn.run(`UPDATE crew_events SET delivered_at = ? WHERE delivered_at IS NULL AND id IN (${placeholders(ids)})`, [Date.now(), ...ids]);
    },
  }),

  "crew.ask": defineOp({
    tx: true,
    run: ({ conn }, ask: { id: string; crewId: string; runId: string; questions: AskQuestion[] }): void => {
      conn.run(`INSERT INTO crew_asks (id, crew_id, run_id, questions, created_at) VALUES (?, ?, ?, ?, ?)`, [
        ask.id, ask.crewId, ask.runId, JSON.stringify(ask.questions), Date.now(),
      ]);
    },
  }),

  /** Close a question. With an answer, the orchestrator is owed it: both are
   *  one write. Null when it was closed already. */
  "crew.closeAsk": defineOp({
    tx: true,
    run: (ctx, id: string, answer: CrewAskAnswer | null): CrewAsk | null => {
      const ask = ctx.modules.crews.ask(id);
      if (!ask || ask.closedAt !== null) return null;
      ctx.conn.run(`UPDATE crew_asks SET closed_at = ? WHERE id = ?`, [Date.now(), id]);
      if (answer) saveNews(ctx, { crewId: ask.crewId, key: `answer:${id}`, kind: "answer", taskId: null, payload: { questions: ask.questions, answer } });
      return ask;
    },
  }),
};
