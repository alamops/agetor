import type { Database } from "bun:sqlite";
import { EARLIER_TASKS_ID, type Crew, type CrewAction, type CrewActionInput, type CrewAgent, type CrewFolder, type CrewNote, type CrewOutside, type CrewPipeline } from "../../shared/crew.ts";
import { readCrewConnection } from "../../shared/connections.ts";
import { type GitAuthor, readGitPermissions } from "../../shared/crew-git.ts";
import type { HeardEvent } from "./ops/crew-follow-ops.ts";
import type { AskQuestion } from "../interactions.ts";

/** Something that happened in a project, by kind (`crew/news.ts` writes and words them). */
export type CrewNewsEvent =
  | { kind: "run-ended"; payload: { runId: string } }
  | { kind: "pipeline"; payload: { status: "done" | "blocked" | "cancelled" } }
  | { kind: "review"; payload: { stepId: string; seq: number } }
  | { kind: "question"; payload: { requestId: string } }
  | { kind: "start-failed"; payload: { error: string } }
  | { kind: "answer"; payload: { questions: AskQuestion[]; answer: CrewAskAnswer } }
  /** An action it asked for came to nothing: the user said no, or `error`. For one in Git `done` says that it was done after all. */
  | { kind: "action"; payload: { action: CrewActionInput; error: string | null; done?: string } }
  /** A task's pull request was merged or closed, somebody wrote on its issue, or it could not put its pull request right. */
  | { kind: "follow"; payload: { what: "merged" | "closed" | "stuck" | "comment"; url: string; comment?: Extract<HeardEvent, { kind: "comment" }>["payload"]; wrong?: string[] } }
  /** What the agent of a task wrote to it, or of the step with this name. */
  | { kind: "message"; payload: { step: string | null; text: string } }
  | { kind: "no-tools"; payload: Record<string, never> }
  /** What its tools answered to the calls in its reply; null when those could not be read. */
  | { kind: "tool-answers"; payload: { answers: { tool: string; text: string; failed: boolean }[] | null } };

/** `key` names the event itself: the same one is saved once. */
export type CrewNewsInput = CrewNewsEvent & { crewId: string; key: string; taskId: string | null };
export type CrewNews = CrewNewsEvent & { id: number; crewId: string; taskId: string | null; batch: string | null; createdAt: number };

export interface CrewAsk {
  id: string;
  crewId: string;
  runId: string;
  questions: AskQuestion[];
  createdAt: number;
  closedAt: number | null;
}

/** What the user answered: one entry for each question, or that they skipped it. */
export type CrewAskAnswer = { skipped: true } | { answers: { selected: string[]; custom?: string }[] };

type AskRow = { id: string; crew_id: string; run_id: string; questions: string; created_at: number; closed_at: number | null };
const toAsk = (r: AskRow): CrewAsk => ({
  id: r.id, crewId: r.crew_id, runId: r.run_id, questions: JSON.parse(r.questions), createdAt: r.created_at, closedAt: r.closed_at,
});

export type ActionRow = { id: string; task_id: string; kind: CrewAction["kind"]; args: string; held: CrewAction["held"]; created_at: number; title: string; by_lead: number };
export const ACTION_COLUMNS = `a.id, a.task_id, a.kind, a.args, a.held, a.created_at, t.title, t.crew_lead_of IS NOT NULL AS by_lead`;
type ActionArgs = Pick<CrewAction, "text" | "step" | "decision" | "next" | "seq"> & Partial<Pick<CrewAction, "git" | "comments">>;
export const toAction = (r: ActionRow): CrewAction => ({
  id: r.id, taskId: r.task_id, kind: r.kind, title: r.title, git: null, ...(JSON.parse(r.args) as ActionArgs), byLead: r.by_lead === 1, held: r.held, createdAt: r.created_at,
});

type CrewRow = {
  id: string;
  name: string;
  instructions: string;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
  max_parallel: number | null;
  lead_next: string | null;
  lead_off: number;
  autonomy: Crew["autonomy"];
  max_starts: number | null;
  max_retries: number | null;
  custom_pipelines: Crew["customPipelines"];
  max_agents: number | null;
  quota_reserve: number | null;
  lead_starts: number;
  paused_at: number | null;
  git_permissions: string | null;
  follow: Crew["follow"];
  max_rounds: number | null;
  trusted_authors: string;
  browser_profile: string | null;
  devices: string;
};

const authorsOf = (saved: string): GitAuthor[] => JSON.parse(saved) as GitAuthor[];

/** The reads. Every write is an op (`ops/crew-ops.ts`). */
export function makeCrews(conn: Database) {
  const toCrew = (r: CrewRow): Crew => ({
    id: r.id,
    name: r.name,
    instructions: r.instructions,
    folders: conn.query<CrewFolder, [string]>(`SELECT path, base FROM crew_folders WHERE crew_id = ? ORDER BY pos`).all(r.id),
    skills: conn.query<{ name: string }, [string]>(`SELECT name FROM crew_skills WHERE crew_id = ? ORDER BY pos`).all(r.id).map((s) => s.name),
    pipelines: conn
      .query<Omit<CrewPipeline, "leadReviews"> & { leadReviews: number }, [string]>(
        `SELECT pipeline_id AS pipelineId, purpose, lead_reviews AS leadReviews FROM crew_pipelines WHERE crew_id = ? ORDER BY pos`,
      )
      .all(r.id)
      .map((p) => ({ ...p, leadReviews: p.leadReviews === 1 })),
    agents: conn.query<CrewAgent, [string]>(`SELECT profile_id AS profileId, purpose FROM crew_agents WHERE crew_id = ? ORDER BY pos`).all(r.id),
    connections: conn
      .query<{ connectionId: string; read: string; change: string; tools: string; trusted: number }, [string]>(
        `SELECT connection_id AS connectionId, read_level AS read, change_level AS "change", tools, trusted FROM crew_connections WHERE crew_id = ? ORDER BY pos`,
      )
      .all(r.id)
      .map(readCrewConnection),
    notes: conn
      .query<Omit<CrewNote, "byLead"> & { byLead: number }, [string]>(
        `SELECT id, text, by_lead AS byLead, updated_at AS updatedAt FROM crew_notes WHERE crew_id = ? ORDER BY created_at, rowid`,
      )
      .all(r.id)
      .map((n) => ({ ...n, byLead: n.byLead === 1 })),
    leadNext: r.lead_next === null ? null : JSON.parse(r.lead_next),
    maxParallel: r.max_parallel,
    leadOff: r.lead_off === 1,
    autonomy: r.autonomy,
    maxStarts: r.max_starts,
    maxRetries: r.max_retries,
    customPipelines: r.custom_pipelines,
    maxAgents: r.max_agents,
    quotaReserve: r.quota_reserve,
    leadStarts: r.lead_starts,
    pausedAt: r.paused_at,
    outside: conn
      .query<Omit<CrewOutside, "authors"> & { authors: string }, [string]>(
        `SELECT id, label, url, task_id AS taskId, authors FROM crew_outside WHERE crew_id = ? AND trusted_at IS NULL ORDER BY read_at, rowid`,
      )
      .all(r.id)
      .map((o) => ({ ...o, authors: authorsOf(o.authors) })),
    actions: conn
      .query<ActionRow, [string]>(
        `SELECT ${ACTION_COLUMNS} FROM crew_actions a JOIN tasks t ON t.id = a.task_id
          WHERE a.crew_id = ? AND a.closed_at IS NULL AND t.archived_at IS NULL ORDER BY a.created_at, a.rowid`,
      )
      .all(r.id)
      .map(toAction),
    git: readGitPermissions(r.git_permissions === null ? {} : JSON.parse(r.git_permissions)),
    follow: r.follow,
    maxRounds: r.max_rounds,
    trustedAuthors: authorsOf(r.trusted_authors),
    browserProfile: r.browser_profile,
    devices: JSON.parse(r.devices) as Crew["devices"],
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    archivedAt: r.archived_at,
  });
  return {
    /** By name, Earlier tasks last. Archived ones come along: the caller decides what to show. */
    list(): Crew[] {
      return conn.query<CrewRow, [string]>(`SELECT * FROM crews ORDER BY id = ?, name_key, id`).all(EARLIER_TASKS_ID).map(toCrew);
    },
    get(id: string): Crew | null {
      const row = conn.query<CrewRow, [string]>(`SELECT * FROM crews WHERE id = ?`).get(id);
      return row ? toCrew(row) : null;
    },
    /**
     * Whether the orchestrator of its project decides the human steps of this
     * pipeline task now. Not while it rests or the user has to trust something
     * first: then nobody would.
     */
    leadReviews(taskId: string): boolean {
      return conn
        .query<{ n: number }, [string]>(
          `SELECT 1 AS n FROM tasks t JOIN crews c ON c.id = t.crew_id JOIN crew_pipelines p ON p.crew_id = c.id AND p.pipeline_id = t.pipeline_id
            WHERE t.id = ? AND p.lead_reviews = 1 AND c.lead_off = 0 AND c.archived_at IS NULL AND c.paused_at IS NULL
              AND NOT EXISTS (SELECT 1 FROM crew_outside o WHERE o.crew_id = c.id AND o.trusted_at IS NULL)
              AND EXISTS (SELECT 1 FROM tasks l JOIN runs r ON r.task_id = l.id WHERE l.crew_lead_of = c.id)`,
        )
        .get(taskId) !== null;
    },
    /** Ids of the crews with a start that waits for a free place. */
    waiting(): string[] {
      return conn
        .query<{ id: string }, []>(`SELECT DISTINCT crew_id AS id FROM tasks WHERE crew_id IS NOT NULL AND crew_queued_at IS NOT NULL`)
        .all()
        .map((r) => r.id);
    },
    /** What a project's orchestrator has not been told yet, oldest first. */
    owedNews(crewId: string): CrewNews[] {
      return conn
        .query<{ id: number; crew_id: string; kind: string; task_id: string | null; payload: string; batch: string | null; created_at: number }, [string]>(
          `SELECT id, crew_id, kind, task_id, payload, batch, created_at FROM crew_events WHERE crew_id = ? AND delivered_at IS NULL ORDER BY id`,
        )
        .all(crewId)
        .map((r) => ({ id: r.id, crewId: r.crew_id, kind: r.kind, taskId: r.task_id, payload: JSON.parse(r.payload), batch: r.batch, createdAt: r.created_at }) as CrewNews);
    },
    /** Whether an event with this key was saved, delivered or not. */
    hasNews(key: string): boolean {
      return conn.query<{ n: number }, [string]>(`SELECT 1 AS n FROM crew_events WHERE key = ?`).get(key) !== null;
    },
    /** Ids of the crews with something their orchestrator has not been told, or another harness that waits to lead them. */
    owing(): string[] {
      return conn
        .query<{ id: string }, []>(`SELECT crew_id AS id FROM crew_events WHERE delivered_at IS NULL UNION SELECT id FROM crews WHERE lead_next IS NOT NULL`)
        .all()
        .map((r) => r.id);
    },
    ask(id: string): CrewAsk | null {
      const row = conn.query<AskRow, [string]>(`SELECT * FROM crew_asks WHERE id = ?`).get(id);
      return row ? toAsk(row) : null;
    },
    /** The open questions of one project, or of every one whose orchestrator doesn't rest. */
    openAsks(crewId?: string): CrewAsk[] {
      const rows = crewId === undefined
        ? conn.query<AskRow, []>(`SELECT a.* FROM crew_asks a JOIN crews c ON c.id = a.crew_id WHERE a.closed_at IS NULL AND c.archived_at IS NULL AND c.lead_off = 0 ORDER BY a.created_at`).all()
        : conn.query<AskRow, [string]>(`SELECT * FROM crew_asks WHERE crew_id = ? AND closed_at IS NULL ORDER BY created_at`).all(crewId);
      return rows.map(toAsk);
    },
  };
}
