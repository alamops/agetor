// The tasks of a v2 project follow their pull requests and issues
// (docs/architecture/crew-lead.md#following): what each one follows, what was
// heard there, and what of it waits.
//
// Something heard  waiting ──claim──▶ in a message ──settle──▶ done
//                    ▲                     │
//                    └───────settle────────┘ (the message never arrived)
//
// A comment by a stranger is `held` first, on a card, until the user says yes. So
// is one by a bot, once the task has worked on bots' comments often enough.

import type { Crew, CrewActionInput } from "../../../shared/crew.ts";
import { type CrewFollow, type FollowedItem, gitPlaceOf, type HeldComment, placeText, type TaskFollow } from "../../../shared/crew-follow.ts";
import type { GitAuthor } from "../../../shared/crew-git.ts";
import { parseTaskPrs } from "../../../shared/task-prs.ts";
import { parseTaskRepositories } from "../task-parsers.ts";
import { saveNews } from "./crew-lead-ops.ts";
import { holdAction } from "./crew-run-ops.ts";
import { defineOp, type OpCtx } from "./define.ts";

/** How a pull request or an issue stood at the last look. */
export interface FollowSeen {
  /** As its host gives it, to see whether anything changed. */
  updatedAt: string;
  /** The last commit, and what is wrong with it. */
  head: string | null;
  failing: string[];
  /** Checks that still run, or run again. */
  running?: string[];
  pending: boolean;
  conflict: boolean;
  /** When something changed last, and how many looks have failed since one worked. */
  changedAt: number;
  fails: number;
  /** It was closed or merged by then. */
  ended?: boolean;
}

export type HeardEvent =
  | {
      kind: "comment";
      payload: {
        /** Null: the host names nobody. */
        by: GitAuthor | null;
        /** A program wrote it. */
        bot?: boolean;
        did: string;
        url: string | null;
        at: string;
        text: string;
        /** The file and line it is about. */
        where?: string;
        /** What `git_act` answers it by. */
        commentId?: number;
      };
    }
  | { kind: "check"; payload: { name: string; url: string | null; sha: string } }
  | { kind: "conflict"; payload: { base: string; sha: string } }
  | { kind: "push"; payload: { sha: string; branch: string } }
  | { kind: "merged" | "closed"; payload: Record<string, never> };

export type HeardInput = HeardEvent & {
  key: string;
  held?: boolean;
  /** Not news: it was so before the task followed it. */
  silent?: boolean;
  /** The connected account wrote it, so an agent can have. */
  mine?: { digest: string; at: number };
};
export type Heard = HeardEvent & { id: number; url: string; key: string; batch: string | null };

/** One place to look at now. */
export interface DueFollow {
  taskId: string;
  crewId: string;
  url: string;
  kind: "pull" | "issue";
  number: number;
  dir: string;
  since: number;
  seen: Partial<FollowSeen>;
  /** Its task is at work. */
  working: boolean;
  follow: CrewFollow;
}

type HeardRow = { id: number; url: string; key: string; kind: string; payload: string; batch: string | null };
const toHeard = (r: HeardRow): Heard => ({ id: r.id, url: r.url, key: r.key, kind: r.kind, payload: JSON.parse(r.payload), batch: r.batch }) as Heard;
const marks = (all: readonly unknown[]): string => all.map(() => "?").join(", ");

/** What a project does with what happens. One that may not read its Git hosts doesn't look. */
const followOf = (crew: Pick<Crew, "follow" | "git" | "archivedAt">): CrewFollow => (crew.archivedAt !== null || crew.git.read === "off" ? "off" : crew.follow);

/** A pull request opened just now: what was written there since then counts. For an older one it begins now. */
const JUST_NOW_MS = 60 * 60_000;
/** The clocks of the host and this computer are not the same. */
const CLOCKS_MS = 60_000;
const sinceOf = (made: number, now: number): number => (now - made < JUST_NOW_MS ? made : now) - CLOCKS_MS;

type FollowableRow = { id: string; prs: string; repositories: string; workdir: string; issue_url: string | null; issue_repo_path: string | null; created_at: number };

/** Every address a task follows. */
function placesOf(t: FollowableRow): { url: string; dir: string; made: number }[] {
  const several = parseTaskRepositories(t.repositories);
  return [
    ...parseTaskPrs(t.prs).map((p) => ({ url: p.url, dir: t.workdir, made: p.createdAt })),
    ...several.flatMap((r) => (r.prs ?? []).map((p) => ({ url: p.url, dir: r.path, made: p.createdAt }))),
    ...(t.issue_url ? [{ url: t.issue_url, dir: t.issue_repo_path ?? several[0]?.path ?? t.workdir, made: t.created_at }] : []),
  ];
}

/** Letters and digits of a text, for a look into a command line, where the rest can be escaped. */
const bare = (text: string): string => text.replace(/\\+[nrt]/g, " ").replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
const POSTS = /\bgh\b|\bglab\b|\bcurl\b/;
/** Under this many letters a text can stand in a run by chance. */
const TELLING = 20;

/**
 * Whether an agent of the project wrote a comment that stands under the user's
 * own account: it was posted with `git_act`, or its text is part of what the
 * task did around that time, as with a `gh` of its own.
 */
function isEcho({ conn, modules }: OpCtx, crewId: string, taskId: string, text: string, { digest, at }: { digest: string; at: number }): boolean {
  if (conn.query(`SELECT 1 FROM crew_posted WHERE crew_id = ? AND digest = ?`).get(crewId, digest)) return true;
  const words = bare(text).slice(0, 200);
  if (!words) return false;
  const near = [at - 10 * CLOCKS_MS, at + CLOCKS_MS] as const;
  const runs = conn
    .query<{ id: string }, [string, string, number, number]>(
      `SELECT r.id FROM runs r JOIN tasks t ON t.id = r.task_id
        WHERE (t.id = ? OR t.pipeline_parent_id = ?) AND r.started_at <= ? AND (r.ended_at IS NULL OR r.ended_at >= ?)`,
    )
    .all(taskId, taskId, near[1], near[0]);
  return runs.some((r) => modules.runs.workBetween(r.id, ...near).some((did) => (words.length >= TELLING || POSTS.test(did)) && bare(did).includes(words)));
}

/** Why the user has to say yes to a comment (`crew_heard.held`). */
const HELD = { no: 0, stranger: 1, rounds: 2 } as const;

/** Put what a task holds back on one card, or take the card away when nothing is left. */
function rehold(ctx: OpCtx, crewId: string, taskId: string): void {
  const { conn } = ctx;
  const held = conn
    .query<HeardRow & { held: number }, [string]>(`SELECT id, url, key, kind, payload, batch, held FROM crew_heard WHERE task_id = ? AND held <> 0 AND done_at IS NULL ORDER BY id`)
    .all(taskId);
  const comments = held
    .map(toHeard)
    .flatMap((h): HeldComment[] => (h.kind === "comment" ? [{ id: h.id, by: h.payload.by ?? { key: "", name: "an unknown account" }, did: h.payload.did, url: h.payload.url, text: h.payload.text.slice(0, 4_000) }] : []));
  if (comments.length === 0) {
    // Also that of an archived task, which its project doesn't show.
    conn.run(`UPDATE crew_actions SET closed_at = ? WHERE task_id = ? AND kind = 'comment' AND closed_at IS NULL`, [Date.now(), taskId]);
    return;
  }
  const card = ctx.modules.crews.get(crewId)?.actions.find((a) => a.taskId === taskId && a.kind === "comment");
  if (JSON.stringify(card?.comments?.map((c) => c.id)) === JSON.stringify(comments.map((c) => c.id))) return;
  const action: CrewActionInput = { taskId, kind: "comment", text: "", step: null, decision: null, next: [], seq: null, git: null, comments };
  holdAction(ctx, crewId, action, held.some((h) => h.held === HELD.stranger) ? "outside" : "rounds");
}

/** The orchestrator hears of an end, and of what is said on the issue: both can change the plan. */
function tellLead(ctx: OpCtx, crewId: string, taskId: string, heard: HeardEvent & { url: string; key: string }): void {
  if (heard.kind !== "merged" && heard.kind !== "closed" && !(heard.kind === "comment" && gitPlaceOf(heard.url)?.kind === "issue")) return;
  // One without a conversation finds it when it looks.
  const listens = ctx.conn.query(`SELECT 1 FROM tasks l JOIN runs r ON r.task_id = l.id WHERE l.crew_lead_of = ? LIMIT 1`).get(crewId) !== null;
  if (!listens) return;
  saveNews(ctx, {
    crewId, taskId, key: `follow:${taskId}:${heard.key}`, kind: "follow",
    payload: { what: heard.kind, url: heard.url, ...(heard.kind === "comment" ? { comment: heard.payload } : {}) },
  });
}

export const crewFollowOps = {
  /** Make the rows say what is to be followed now: something new gets one, and what is not followed any more loses it, with what waited there. */
  "follow.sync": defineOp({
    tx: true,
    run: (ctx): void => {
      const { conn, modules } = ctx;
      const now = Date.now();
      const wanted = new Set<string>();
      const known = new Set(conn.query<{ task_id: string; url: string }, []>(`SELECT task_id, url FROM crew_follows`).all().map((r) => `${r.task_id} ${r.url}`));
      const crews = conn.query<{ crew_id: string }, []>(`SELECT DISTINCT crew_id FROM tasks WHERE crew_id IS NOT NULL`).all().map((r) => modules.crews.get(r.crew_id));
      for (const crew of crews) {
        if (!crew || followOf(crew) === "off") continue;
        const followable = conn
          .query<FollowableRow, [string]>(
            `SELECT id, prs, repositories, workdir, issue_url, issue_repo_path, created_at FROM tasks
              WHERE crew_id = ? AND archived_at IS NULL AND pipeline_parent_id IS NULL AND crew_lead_of IS NULL AND crew_follow_off = 0
                AND (prs <> '[]' OR repositories <> '[]' OR issue_url IS NOT NULL)`,
          )
          .all(crew.id);
        for (const t of followable) {
          for (const { url, dir, made } of placesOf(t)) {
            const place = gitPlaceOf(url);
            const id = `${t.id} ${url}`;
            if (!place || wanted.has(id)) continue;
            wanted.add(id);
            if (known.has(id)) continue;
            conn.run(`INSERT INTO crew_follows (task_id, url, kind, number, dir, since, next_at) VALUES (?, ?, ?, ?, ?, ?, ?)`, [t.id, url, place.kind, place.number, dir, sinceOf(made, now), now]);
          }
        }
      }
      const gone = [...known].filter((id) => !wanted.has(id));
      for (const id of gone) {
        const [taskId, url] = [id.slice(0, id.indexOf(" ")), id.slice(id.indexOf(" ") + 1)];
        conn.run(`DELETE FROM crew_follows WHERE task_id = ? AND url = ?`, [taskId, url]);
        conn.run(`UPDATE crew_heard SET done_at = ? WHERE task_id = ? AND url = ? AND done_at IS NULL`, [now, taskId, url]);
        const crewId = modules.tasks.get(taskId)?.crewId;
        if (crewId) rehold(ctx, crewId, taskId);
      }
    },
  }),

  /** What to look at now, and how much is followed in each folder: the looks share what its host allows. */
  "follow.due": defineOp({
    tx: false,
    run: ({ conn, modules }, now: number, max: number): { due: DueFollow[]; open: { dir: string; count: number }[] } => ({
      due: conn
        .query<{ task_id: string; crew_id: string; url: string; kind: "pull" | "issue"; number: number; dir: string; since: number; seen: string; working: number }, [number, number]>(
          `SELECT f.task_id, t.crew_id, f.url, f.kind, f.number, f.dir, f.since, f.seen, t."column" = 'running' AS working
             FROM crew_follows f JOIN tasks t ON t.id = f.task_id WHERE f.next_at <= ? AND t.crew_id IS NOT NULL ORDER BY f.next_at LIMIT ?`,
        )
        .all(now, max)
        .map((r) => ({
          taskId: r.task_id, crewId: r.crew_id, url: r.url, kind: r.kind, number: r.number, dir: r.dir, since: r.since, seen: JSON.parse(r.seen), working: r.working === 1,
          follow: modules.crews.get(r.crew_id)?.follow ?? "off",
        })),
      open: conn.query<{ dir: string; count: number }, []>(`SELECT dir, COUNT(*) AS count FROM crew_follows WHERE next_at IS NOT NULL GROUP BY dir`).all(),
    }),
  }),

  /** Of these things, the ones the task has not heard of. */
  "follow.unheard": defineOp({
    tx: false,
    run: ({ conn }, taskId: string, keys: string[]): string[] => {
      const heard = conn.query(`SELECT 1 FROM crew_heard WHERE task_id = ? AND key = ?`);
      return keys.filter((k) => heard.get(taskId, k) === null);
    },
  }),

  /** The look did not work. */
  "follow.failed": defineOp({
    tx: true,
    run: ({ conn }, taskId: string, url: string, seen: Partial<FollowSeen>, error: string, nextAt: number): void => {
      conn.run(`UPDATE crew_follows SET seen = ?, error = ?, next_at = ?, checked_at = ? WHERE task_id = ? AND url = ?`, [JSON.stringify(seen), error, nextAt, Date.now(), taskId, url]);
    },
  }),

  /** Keep what a look found. Answers what of it is news. */
  "follow.saw": defineOp({
    tx: true,
    run: (ctx, at: Pick<DueFollow, "taskId" | "crewId" | "url" | "follow">, look: { state: FollowedItem["state"]; seen: FollowSeen; nextAt: number | null; events: HeardInput[]; right: boolean }): Heard[] => {
      const { conn } = ctx;
      const { taskId, crewId, url } = at;
      const now = Date.now();
      const { seen, right } = look;
      const known = conn.run(
        `UPDATE crew_follows SET state = ?, seen = ?, error = NULL, checked_at = ?, next_at = ?, tries = CASE WHEN ? THEN 0 ELSE tries END WHERE task_id = ? AND url = ?`,
        [look.state, JSON.stringify(seen), now, look.nextAt, right ? 1 : 0, taskId, url],
      ).changes > 0;
      // Following ended while the host was asked.
      if (!known) return [];
      const fresh: Heard[] = [];
      for (const { key, held, silent, mine, ...event } of look.events) {
        const echo = mine !== undefined && event.kind === "comment" && isEcho(ctx, crewId, taskId, event.payload.text, mine);
        const ends = event.kind === "merged" || event.kind === "closed";
        const over = silent || echo || (at.follow === "tell" && !ends);
        const row = conn
          .query<{ id: number }, [string, string, string, string, string, number, number, number | null]>(
            `INSERT OR IGNORE INTO crew_heard (task_id, url, key, kind, payload, held, created_at, done_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
          )
          .get(taskId, url, key, event.kind, JSON.stringify(event.payload), held && !over ? HELD.stranger : HELD.no, now, over ? now : null);
        if (!row || silent || echo) continue;
        fresh.push({ ...event, id: row.id, url, key, batch: null });
        if (at.follow === "act" && !held) tellLead(ctx, crewId, taskId, { ...event, url, key });
      }
      if (fresh.length > 0) rehold(ctx, crewId, taskId);
      return fresh;
    },
  }),

  /** What waits for a task, oldest first, without what the user has to allow. */
  "follow.open": defineOp({
    tx: false,
    run: ({ conn }, taskId: string): { heard: Heard[]; follows: { url: string; state: FollowedItem["state"]; seen: Partial<FollowSeen>; tries: number }[]; rounds: number } => ({
      heard: conn
        .query<HeardRow, [string]>(`SELECT id, url, key, kind, payload, batch FROM crew_heard WHERE task_id = ? AND held = 0 AND done_at IS NULL ORDER BY id`)
        .all(taskId)
        .map(toHeard),
      follows: conn
        .query<{ url: string; state: FollowedItem["state"]; seen: string; tries: number }, [string]>(`SELECT url, state, seen, tries FROM crew_follows WHERE task_id = ?`)
        .all(taskId)
        .map((r) => ({ ...r, seen: JSON.parse(r.seen) })),
      rounds: conn.query<{ n: number }, [string]>(`SELECT crew_bot_rounds AS n FROM tasks WHERE id = ?`).get(taskId)?.n ?? 0,
    }),
  }),

  /** Tasks for which something waits. */
  "follow.owing": defineOp({
    tx: false,
    run: ({ conn }): string[] =>
      conn.query<{ id: string }, []>(`SELECT DISTINCT task_id AS id FROM crew_heard WHERE done_at IS NULL AND held = 0`).all().map((r) => r.id),
  }),

  /** Put these in the message `batch`. */
  "follow.claim": defineOp({
    tx: true,
    run: ({ conn }, ids: number[], batch: string): void => {
      conn.run(`UPDATE crew_heard SET batch = ? WHERE done_at IS NULL AND batch IS NULL AND id IN (${marks(ids)})`, [batch, ...ids]);
    },
  }),

  /** The message `batch` arrived, or never will. */
  "follow.settle": defineOp({
    tx: true,
    run: ({ conn }, batch: string, arrived: boolean): void => {
      if (arrived) conn.run(`UPDATE crew_heard SET done_at = ? WHERE batch = ? AND done_at IS NULL`, [Date.now(), batch]);
      else conn.run(`UPDATE crew_heard SET batch = NULL WHERE batch = ? AND done_at IS NULL`, [batch]);
    },
  }),

  /** These are over. */
  "follow.done": defineOp({
    tx: true,
    run: ({ conn }, ids: number[]): void => {
      conn.run(`UPDATE crew_heard SET done_at = ? WHERE done_at IS NULL AND id IN (${marks(ids)})`, [Date.now(), ...ids]);
    },
  }),

  /** The task has worked on what bots wrote often enough: the user says whether it goes on with these. */
  "follow.hold": defineOp({
    tx: true,
    run: (ctx, crewId: string, taskId: string, ids: number[]): void => {
      ctx.conn.run(`UPDATE crew_heard SET held = ? WHERE done_at IS NULL AND batch IS NULL AND id IN (${marks(ids)})`, [HELD.rounds, ...ids]);
      rehold(ctx, crewId, taskId);
    },
  }),

  /** A person said something to the task. True when it was counting rounds with bots. */
  "follow.heardPerson": defineOp({
    tx: true,
    run: ({ conn }, taskId: string): boolean => conn.run(`UPDATE tasks SET crew_bot_rounds = 0 WHERE id = ? AND crew_bot_rounds > 0`, [taskId]).changes > 0,
  }),

  /** A task goes to work on what it heard: that counts as a start of its project's, and as a try to put `urls` right. `by`: who wrote, if anybody did. */
  "follow.wakes": defineOp({
    tx: true,
    run: ({ conn }, taskId: string, crewId: string, urls: string[], by: "person" | "bots" | null): void => {
      if (by) conn.run(`UPDATE tasks SET crew_bot_rounds = CASE WHEN ? THEN crew_bot_rounds + 1 ELSE 0 END WHERE id = ?`, [by === "bots" ? 1 : 0, taskId]);
      conn.run(`UPDATE crews SET lead_starts = lead_starts + 1 WHERE id = ? AND lead_off = 0`, [crewId]);
      if (urls.length > 0) conn.run(`UPDATE crew_follows SET tries = tries + 1 WHERE task_id = ? AND url IN (${marks(urls)})`, [taskId, ...urls]);
    },
  }),

  /**
   * What the user said about comments that wait: the task may have those of
   * `ids`, or may not. What people wrote whom the user trusts by now goes to it
   * in any case, and what bots wrote once the task may answer them again.
   * Answers the tasks that have something new.
   */
  "follow.judge": defineOp({
    tx: true,
    run: (ctx, crewId: string, said: { ids: number[]; allow: boolean } | null): string[] => {
      const { conn, modules } = ctx;
      const crew = modules.crews.get(crewId);
      if (!crew) return [];
      const trusted = new Set(crew.trustedAuthors.map((a) => a.key));
      const held = conn
        .query<HeardRow & { task_id: string; held: number; rounds: number }, [string]>(
          `SELECT h.id, h.url, h.key, h.kind, h.payload, h.batch, h.task_id, h.held, t.crew_bot_rounds AS rounds FROM crew_heard h JOIN tasks t ON t.id = h.task_id
            WHERE t.crew_id = ? AND h.held <> 0 AND h.done_at IS NULL ORDER BY h.id`,
        )
        .all(crewId);
      const touched = new Set<string>();
      for (const row of held) {
        const heard = toHeard(row);
        const named = said?.ids.includes(row.id) ?? false;
        const free = row.held === HELD.rounds
          ? crew.maxRounds === null || row.rounds < crew.maxRounds
          : heard.kind === "comment" && heard.payload.by !== null && trusted.has(heard.payload.by.key);
        const yes = (named && said!.allow) || free;
        if (!yes && !named) continue;
        touched.add(row.task_id);
        if (yes) conn.run(`UPDATE crew_heard SET held = 0 WHERE id = ?`, [row.id]);
        else conn.run(`UPDATE crew_heard SET done_at = ? WHERE id = ?`, [Date.now(), row.id]);
        if (yes && named) conn.run(`UPDATE tasks SET crew_bot_rounds = 0 WHERE id = ?`, [row.task_id]);
        // Of a bot's it heard before.
        if (yes && row.held === HELD.stranger) tellLead(ctx, crewId, row.task_id, heard);
      }
      for (const taskId of touched) rehold(ctx, crewId, taskId);
      return [...touched];
    },
  }),

  /** What an agent is about to post, so that nobody hears it as news. */
  "follow.posted": defineOp({
    tx: true,
    run: ({ conn }, crewId: string, digests: string[]): void => {
      for (const digest of digests) conn.run(`INSERT OR IGNORE INTO crew_posted (crew_id, digest) SELECT id, ? FROM crews WHERE id = ?`, [digest, crewId]);
    },
  }),

  /** Look at what a task follows, and at `url`, no later than at `at`. */
  "follow.hurry": defineOp({
    tx: true,
    run: ({ conn }, taskId: string, url: string | null, at: number): void => {
      conn.run(`UPDATE crew_follows SET next_at = ? WHERE (task_id = ? OR url = ?) AND next_at > ?`, [at, taskId, url, at]);
    },
  }),

  /** The user has one task follow or not. Turned on again it gets a new number of tries. */
  "follow.set": defineOp({
    tx: true,
    run: ({ conn }, taskId: string, on: boolean): boolean =>
      conn.run(`UPDATE tasks SET crew_follow_off = ? WHERE id = ? AND crew_id IS NOT NULL AND pipeline_parent_id IS NULL AND crew_lead_of IS NULL`, [on ? 0 : 1, taskId]).changes > 0,
  }),

  /** What a task follows, for the app. Null: it has no project, or is not one the user sees. */
  "follow.of": defineOp({
    tx: false,
    run: ({ conn, modules }, taskId: string): TaskFollow | null => {
      const task = conn
        .query<{ crew_id: string; off: number }, [string]>(
          `SELECT crew_id, crew_follow_off AS off FROM tasks WHERE id = ? AND crew_id IS NOT NULL AND pipeline_parent_id IS NULL AND crew_lead_of IS NULL`,
        )
        .get(taskId);
      const crew = task && modules.crews.get(task.crew_id);
      if (!crew) return null;
      const items = conn
        .query<{ url: string; state: FollowedItem["state"]; seen: string; checked_at: number | null; error: string | null }, [string]>(
          `SELECT url, state, seen, checked_at, error FROM crew_follows WHERE task_id = ? ORDER BY kind DESC, number`,
        )
        .all(taskId)
        .map((r): FollowedItem => {
          const seen = JSON.parse(r.seen) as Partial<FollowSeen>;
          return {
            ...gitPlaceOf(r.url)!, url: r.url, state: r.state, failing: seen.failing ?? [], pending: seen.pending ?? false, conflict: seen.conflict ?? false,
            checkedAt: r.checked_at, error: r.error,
          };
        });
      return { on: task.off === 0, project: followOf(crew), items };
    },
  }),
};

/** "commented on pull request 42 of acme/shop" */
export const didOn = (did: string, url: string): string => {
  const place = gitPlaceOf(url);
  return place ? `${did} ${placeText(place)}` : did;
};
