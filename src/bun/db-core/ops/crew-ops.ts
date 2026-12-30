// The writes of a crew, a v2 project (docs/architecture/crews.md). A crew is one
// row and four lists, so each write is one op: a reader never sees a project
// with half of its new selection, and a refused one changes nothing.

import { INCOGNITO } from "../../../shared/browser.ts";
import { randomUUID } from "node:crypto";
import { CREW_LIMITS, crewNameKey, EARLIER_TASKS_ID, EARLIER_TASKS_NAME, type Crew, type CrewLeadPick, type CrewNote, type ParsedCrewPatch } from "../../../shared/crew.ts";
import type { DefaultDevices, DefaultDevicesPatch } from "../../../shared/device.ts";
import { BOT_ROUNDS } from "../../../shared/crew-follow.ts";
import { worksOnOutside } from "../../../shared/crew-lead.ts";
import type { ColumnId } from "../../../shared/types.ts";
import { digestOf, saysOf } from "../connections.ts";
import { foldersOf, moveToEarlierTasks, openEarlierTasks, selectFolders } from "../earlier-tasks.ts";
import { folderHolds } from "../folder-holds.ts";
import { OUTSIDE } from "../task-parsers.ts";
import { defineOp, type OpCtx } from "./define.ts";

type CrewRefusal = "name-taken" | "busy" | "not-found" | "unknown-item";

/** `name-taken` and `busy` are the route's 409, `not-found` its 404, `unknown-item` a 400. */
export type CrewWriteResult = { ok: true; crew: Crew } | { ok: false; code: CrewRefusal; error: string };

const refuse = (code: CrewRefusal, error: string): CrewWriteResult => ({ ok: false, code, error });

/** What stops this write, or null. `current` is the crew before it. */
function refusal({ conn }: OpCtx, patch: ParsedCrewPatch, current: Crew | null): CrewWriteResult | null {
  if (patch.name !== undefined) {
    if (current?.id === EARLIER_TASKS_ID) return refuse("name-taken", `"${EARLIER_TASKS_NAME}" keeps its name`);
    const holder = conn.query<{ id: string }, [string]>(`SELECT id FROM crews WHERE name_key = ?`).get(crewNameKey(patch.name));
    if (holder && holder.id !== current?.id) return refuse("name-taken", `project name "${patch.name}" is already in use`);
  }
  // A folder that was taken off the saved list stays where it was selected, so
  // sending the selection back unchanged must keep working.
  const kept = new Set(current?.folders.map((f) => f.path));
  const saved = conn.query(`SELECT 1 FROM projects WHERE path = ?`);
  for (const f of patch.folders ?? []) {
    if (!kept.has(f.path) && !saved.get(f.path)) return refuse("unknown-item", `add this folder to Agetor first: ${f.path}`);
  }
  const pipeline = conn.query(`SELECT 1 FROM pipelines WHERE id = ?`);
  for (const p of patch.pipelines ?? []) {
    if (!pipeline.get(p.pipelineId)) return refuse("unknown-item", `unknown pipeline: ${p.pipelineId}`);
  }
  const agent = conn.query(`SELECT 1 FROM agent_profiles WHERE id = ?`);
  for (const a of patch.agents ?? []) {
    if (!agent.get(a.profileId)) return refuse("unknown-item", `unknown Agent: ${a.profileId}`);
  }
  const connection = conn.query(`SELECT 1 FROM connections WHERE id = ?`);
  for (const c of patch.connections ?? []) {
    if (!connection.get(c.connectionId)) return refuse("unknown-item", `unknown MCP server: ${c.connectionId}`);
  }
  const { browserProfile } = patch;
  if (browserProfile && browserProfile !== INCOGNITO && !conn.query(`SELECT 1 FROM browser_profiles WHERE id = ?`).get(browserProfile)) {
    return refuse("unknown-item", `unknown browser profile: ${browserProfile}`);
  }
  return null;
}

/** As it is saved: only those that are set. */
const devicesWith = (current: DefaultDevices, patch: DefaultDevicesPatch = {}): string => JSON.stringify(Object.fromEntries(Object.entries({ ...current, ...patch }).filter(([, id]) => id)));

/** Replace every list the patch carries. */
function writeLists({ conn, modules }: OpCtx, id: string, patch: ParsedCrewPatch): void {
  if (patch.folders) {
    conn.run(`DELETE FROM crew_folders WHERE crew_id = ?`, [id]);
    patch.folders.forEach((f, pos) => conn.run(`INSERT INTO crew_folders (crew_id, path, base, pos) VALUES (?, ?, ?, ?)`, [id, f.path, f.base, pos]));
  }
  if (patch.skills) {
    conn.run(`DELETE FROM crew_skills WHERE crew_id = ?`, [id]);
    patch.skills.forEach((name, pos) => conn.run(`INSERT INTO crew_skills (crew_id, name, pos) VALUES (?, ?, ?)`, [id, name, pos]));
  }
  if (patch.pipelines) {
    conn.run(`DELETE FROM crew_pipelines WHERE crew_id = ?`, [id]);
    patch.pipelines.forEach((p, pos) =>
      conn.run(`INSERT INTO crew_pipelines (crew_id, pipeline_id, purpose, lead_reviews, pos) VALUES (?, ?, ?, ?, ?)`, [id, p.pipelineId, p.purpose, p.leadReviews ? 1 : 0, pos]));
  }
  if (patch.agents) {
    conn.run(`DELETE FROM crew_agents WHERE crew_id = ?`, [id]);
    patch.agents.forEach((a, pos) => conn.run(`INSERT INTO crew_agents (crew_id, profile_id, purpose, pos) VALUES (?, ?, ?, ?)`, [id, a.profileId, a.purpose, pos]));
  }
  if (patch.connections) {
    conn.run(`DELETE FROM crew_connections WHERE crew_id = ?`, [id]);
    patch.connections.forEach((c, pos) =>
      conn.run(`INSERT INTO crew_connections (crew_id, connection_id, read_level, change_level, tools, trusted, pos) VALUES (?, ?, ?, ?, ?, ?, ?)`, [id, c.connectionId, c.read, c.change, JSON.stringify(c.tools), c.trusted ? 1 : 0, pos]));
    // What the user trusted there before is asked about again.
    const trusted = new Set(patch.connections.flatMap((c) => (c.trusted ? [c.connectionId] : [])));
    for (const c of modules.connections.list()) {
      if (!trusted.has(c.id)) conn.run(`DELETE FROM crew_outside WHERE crew_id = ? AND digest = ? AND trusted_at IS NOT NULL`, [id, digestOf(saysOf(c.id))]);
    }
  }
}

/** Runs in the transaction of its caller. */
export function insertCrew(ctx: OpCtx, input: ParsedCrewPatch & { name: string }): CrewWriteResult {
  const refused = refusal(ctx, input, null);
  if (refused) return refused;
  const id = randomUUID();
  const now = Date.now();
  ctx.conn.run(`INSERT INTO crews (id, name, name_key, instructions, max_parallel, lead_off, autonomy, max_starts, max_retries, quota_reserve, custom_pipelines, max_agents, git_permissions, follow, max_rounds, browser_profile, devices, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
    id, input.name, crewNameKey(input.name), input.instructions ?? "", input.maxParallel ?? null, input.leadOff ? 1 : 0,
    input.autonomy ?? "run", input.maxStarts ?? null, input.maxRetries ?? null, input.quotaReserve ?? null,
    input.customPipelines ?? "allowed", input.maxAgents ?? null, input.git ? JSON.stringify(input.git) : null, input.follow ?? "act", input.maxRounds === undefined ? BOT_ROUNDS : input.maxRounds, input.browserProfile ?? null, devicesWith({}, input.devices), now, now,
  ]);
  writeLists(ctx, id, input);
  return { ok: true, crew: ctx.modules.crews.get(id)! };
}

export type CrewNoteResult = { ok: true; note: CrewNote } | { ok: false; code: "not-found" | "full"; error: string };

/** `from` is the project it was in, and `addedFolders` what its new one did not have. */
export type CrewMoveResult =
  | { ok: true; from: string | null; addedFolders: string[] }
  | { ok: false; code: "not-found" | "not-movable" | "archived" | "full"; error: string };

/** What a crew's queue looks like at one moment. */
export interface CrewQueueState {
  maxParallel: number | null;
  /** Task ids that take a place now. */
  busy: string[];
  /** Task ids that wait, first in line first. */
  waiting: string[];
}

/**
 * The tasks of a crew that take a place: one per task with a live run (a
 * question it asks counts, the agent is still there), and one per pipeline,
 * whatever its number of steps. A pipeline that waits for its human step has
 * nothing running and takes none. `starting` are the starts that have no run
 * row yet, which only the calling process knows.
 */
function busyTasks({ conn }: OpCtx, crewId: string, starting: string[]): string[] {
  const running = conn
    .query<{ id: string }, [string]>(
      `SELECT t.id FROM tasks t
        WHERE t.crew_id = ? AND t.archived_at IS NULL AND (
          t."column" = 'running'
          OR EXISTS (SELECT 1 FROM runs r WHERE r.id = t.run_id AND r.status = 'running')
          OR EXISTS (SELECT 1 FROM tasks s JOIN runs r ON r.id = s.run_id WHERE s.pipeline_parent_id = t.id AND r.status = 'running'))`,
    )
    .all(crewId)
    .map((r) => r.id);
  const member = conn.query(`SELECT 1 FROM tasks WHERE id = ? AND crew_id = ?`);
  return [...new Set([...running, ...starting.filter((id) => member.get(id, crewId))])];
}

export const crewOps = {
  "crew.create": defineOp({
    tx: true,
    run: insertCrew,
  }),

  "crew.update": defineOp({
    tx: true,
    run: (ctx, id: string, patch: ParsedCrewPatch, starting: string[] = []): CrewWriteResult => {
      const current = ctx.modules.crews.get(id);
      if (!current) return refuse("not-found", "not found");
      const refused = refusal(ctx, patch, current);
      if (refused) return refused;
      if (patch.archived && current.archivedAt === null) {
        const busy = busyTasks(ctx, id, starting).length;
        const waiting = ctx.conn.query<{ n: number }, [string]>(`SELECT COUNT(*) AS n FROM tasks WHERE crew_id = ? AND crew_queued_at IS NOT NULL`).get(id)!.n;
        if (busy + waiting > 0) return refuse("busy", "a project with running or waiting tasks can't be archived");
      }
      const name = patch.name ?? current.name;
      const now = Date.now();
      // Archiving again keeps the first date.
      const archivedAt = patch.archived === undefined ? current.archivedAt : patch.archived ? (current.archivedAt ?? now) : null;
      ctx.conn.run(`UPDATE crews SET name = ?, name_key = ?, instructions = ?, archived_at = ?, max_parallel = ?, lead_off = ?, autonomy = ?, max_starts = ?, max_retries = ?, quota_reserve = ?, custom_pipelines = ?, max_agents = ?, git_permissions = ?, follow = ?, max_rounds = ?, trusted_authors = ?, browser_profile = ?, devices = ?, updated_at = ? WHERE id = ?`, [
        name, crewNameKey(name), patch.instructions ?? current.instructions, archivedAt,
        patch.maxParallel === undefined ? current.maxParallel : patch.maxParallel, (patch.leadOff ?? current.leadOff) ? 1 : 0,
        patch.autonomy ?? current.autonomy, patch.maxStarts === undefined ? current.maxStarts : patch.maxStarts,
        patch.maxRetries === undefined ? current.maxRetries : patch.maxRetries,
        patch.quotaReserve === undefined ? current.quotaReserve : patch.quotaReserve,
        patch.customPipelines ?? current.customPipelines, patch.maxAgents === undefined ? current.maxAgents : patch.maxAgents,
        JSON.stringify({ ...current.git, ...patch.git }), patch.follow ?? current.follow, patch.maxRounds === undefined ? current.maxRounds : patch.maxRounds,
        JSON.stringify(current.trustedAuthors.filter((a) => patch.trustedAuthors?.includes(a.key) ?? true)),
        patch.browserProfile === undefined ? current.browserProfile : patch.browserProfile, devicesWith(current.devices, patch.devices), now, id,
      ]);
      writeLists(ctx, id, patch);
      return { ok: true, crew: ctx.modules.crews.get(id)! };
    },
  }),

  /** Who leads the project next; null when nobody waits. */
  "crew.setLeadNext": defineOp({
    tx: true,
    run: ({ conn }, id: string, pick: CrewLeadPick | null): void => {
      conn.run(`UPDATE crews SET lead_next = ? WHERE id = ?`, [pick && JSON.stringify(pick), id]);
    },
  }),

  /** Its lists go with it (`ON DELETE CASCADE`). Its tasks go to Earlier tasks,
   *  and a waiting one leaves the line. The caller doesn't ask it of Earlier
   *  tasks itself, whose tasks have nowhere to go. */
  "crew.delete": defineOp({
    tx: true,
    run: ({ conn }, id: string): boolean => {
      moveToEarlierTasks(conn, id);
      return conn.run(`DELETE FROM crews WHERE id = ?`, [id]).changes > 0;
    },
  }),

  /** Get Earlier tasks ready for a task with these folders. Answers whether that changed the project. */
  "crew.openEarlier": defineOp({
    tx: true,
    run: ({ conn }, folders: string[]): boolean => openEarlierTasks(conn, folders),
  }),

  /** Select one more folder, that of a session the user imports into the project. */
  "crew.selectFolder": defineOp({
    tx: true,
    run: ({ conn, modules }, crewId: string, folder: string): { error: string } | { changed: boolean } => {
      const crew = modules.crews.get(crewId);
      if (!crew) return { error: "unknown project" };
      if (crew.archivedAt !== null) return { error: `project "${crew.name}" is archived` };
      if (crew.folders.some((f) => f.path === folder)) return { changed: false };
      if (selectFolders(conn, crewId, [folder]) === 0) return { error: `project "${crew.name}" has ${CREW_LIMITS.folders} folders already` };
      return { changed: true };
    },
  }),

  /**
   * Move a task to another project, with everything that is its own: its runs, its worktree, its place among those who
   * wait (by when it got in line). The project gets the folders it works on, as with an imported session.
   *
   * What only the old project knew it by stays behind, as in `moveToEarlierTasks`: the key of its start, what held it
   * back, and what the orchestrator there wanted to do with it. What the task itself wants to do in Git, and what was
   * written to it, still waits for the user, in the new one.
   */
  "crew.moveTask": defineOp({
    tx: true,
    run: ({ conn, modules }, taskId: string, to: string): CrewMoveResult => {
      const task = modules.tasks.get(taskId);
      const crew = modules.crews.get(to);
      if (!task) return { ok: false, code: "not-found", error: "not found" };
      if (task.crewLeadOf || task.pipelineParentId) return { ok: false, code: "not-movable", error: "only a task of a project can be moved" };
      if (!crew) return { ok: false, code: "not-found", error: "unknown project" };
      const from = task.crewId ?? null;
      if (from === to) return { ok: true, from, addedFolders: [] };
      if (crew.archivedAt !== null) return { ok: false, code: "archived", error: `project "${crew.name}" is archived` };
      const missing = [...new Set(foldersOf(conn, `id = ?`, [taskId]))].filter((dir) => !crew.folders.some((f) => folderHolds(f.path, dir)));
      // Earlier tasks takes every task, and as many folders as it has room for.
      if (to !== EARLIER_TASKS_ID && crew.folders.length + missing.length > CREW_LIMITS.folders) {
        return { ok: false, code: "full", error: `project "${crew.name}" has no room for the folders of this task: it can have ${CREW_LIMITS.folders}` };
      }
      const added = selectFolders(conn, to, missing);
      // What the task writes counted as text from outside until the user trusts what the orchestrator there had read.
      // Trusting something here says nothing about that, so from now on it is asked about by itself.
      conn.run(
        `UPDATE tasks SET crew_id = ?, crew_start_key = NULL, crew_held = NULL, crew_retries = 0,
                crew_outside = CASE WHEN crew_outside = ? THEN ? ELSE crew_outside END WHERE id = ?`,
        [to, OUTSIDE.lead, OUTSIDE.itself, taskId],
      );
      // It may have been here before, and read more since the user trusted it then.
      if (worksOnOutside(task)) conn.run(`DELETE FROM crew_outside WHERE crew_id = ? AND task_id = ? AND trusted_at IS NOT NULL`, [to, taskId]);
      conn.run(`UPDATE crew_actions SET crew_id = ? WHERE task_id = ? AND closed_at IS NULL AND kind IN ('git', 'comment')`, [to, taskId]);
      conn.run(`UPDATE crew_actions SET closed_at = ? WHERE task_id = ? AND closed_at IS NULL AND kind NOT IN ('git', 'comment')`, [Date.now(), taskId]);
      // A review that waits is told once. The orchestrator here may have to decide it, so it has to hear of it too.
      conn.run(`DELETE FROM crew_events WHERE task_id = ? AND kind = 'review'`, [taskId]);
      return { ok: true, from, addedFolders: missing.slice(0, added) };
    },
  }),

  /** Write one note. `id` null makes a new one; one that isn't there is made
   *  too, unless `existing` says it has to be. */
  "crew.writeNote": defineOp({
    tx: true,
    run: (ctx, crewId: string, note: { id: string | null; text: string; byLead: boolean; existing?: boolean }): CrewNoteResult => {
      const crew = ctx.modules.crews.get(crewId);
      if (!crew) return { ok: false, code: "not-found", error: "not found" };
      const before = crew.notes.find((n) => n.id === note.id);
      if (!before && note.existing && note.id !== null) return { ok: false, code: "not-found", error: "this project has no note with that id" };
      const others = crew.notes.filter((n) => n !== before);
      if (others.length >= CREW_LIMITS.notes) return { ok: false, code: "full", error: `a project can have at most ${CREW_LIMITS.notes} notes` };
      const size = others.reduce((sum, n) => sum + n.text.length, note.text.length);
      if (size > CREW_LIMITS.notesTotal) {
        return { ok: false, code: "full", error: `the notes of a project can have ${CREW_LIMITS.notesTotal} characters together: shorten some or take some away` };
      }
      const id = note.id ?? randomUUID().slice(0, 8);
      const now = Date.now();
      ctx.conn.run(
        `INSERT INTO crew_notes (crew_id, id, text, by_lead, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (crew_id, id) DO UPDATE SET text = excluded.text, by_lead = excluded.by_lead, updated_at = excluded.updated_at`,
        [crewId, id, note.text, note.byLead ? 1 : 0, now, now],
      );
      return { ok: true, note: { id, text: note.text, byLead: note.byLead, updatedAt: now } };
    },
  }),

  "crew.deleteNote": defineOp({
    tx: true,
    run: ({ conn }, crewId: string, id: string): boolean => conn.run(`DELETE FROM crew_notes WHERE crew_id = ? AND id = ?`, [crewId, id]).changes > 0,
  }),

  /** Put a task at the end of its crew's line, in Ready. A task that is in it
   *  keeps its place. Answers the column it was in, or null: no such task. */
  "crew.enqueue": defineOp({
    tx: true,
    run: ({ conn }, taskId: string): ColumnId | null => {
      const row = conn
        .query<{ crew_id: string | null; prev: ColumnId }, [string]>(`SELECT crew_id, "column" AS prev FROM tasks WHERE id = ?`)
        .get(taskId);
      if (!row?.crew_id) return null;
      const last = conn.query<{ at: number | null }, [string]>(`SELECT MAX(crew_queued_at) AS at FROM tasks WHERE crew_id = ?`).get(row.crew_id)!.at;
      const now = Date.now();
      // Never the same moment as the one before it: the order is the order of the starts.
      const at = Math.max(now, (last ?? 0) + 1);
      conn.run(
        `UPDATE tasks SET crew_queued_at = COALESCE(crew_queued_at, ?), crew_start_error = NULL,
                "column" = 'ready', archived_at = NULL, updated_at = ? WHERE id = ?`,
        [at, now, taskId],
      );
      return row.prev;
    },
  }),

  /** Take a task out of the line. Answers whether it was in it. */
  "crew.dequeue": defineOp({
    tx: true,
    run: ({ conn }, taskId: string, error: string | null): boolean => {
      const was = conn.query(`SELECT 1 FROM tasks WHERE id = ? AND crew_queued_at IS NOT NULL`).get(taskId) !== null;
      conn.run(
        `UPDATE tasks SET crew_queued_at = NULL, crew_start_error = ?
          WHERE id = ? AND (crew_queued_at IS NOT NULL OR crew_start_error IS NOT ?)`,
        [error, taskId, error],
      );
      return was;
    },
  }),

  /** The line of one crew. A task that was archived or moved to another column
   *  since it was put there has left it, so its stamp goes first. */
  "crew.queueState": defineOp({
    tx: true,
    run: (ctx, crewId: string, starting: string[]): CrewQueueState => {
      const { conn } = ctx;
      conn.run(
        `UPDATE tasks SET crew_queued_at = NULL
          WHERE crew_id = ? AND crew_queued_at IS NOT NULL AND (archived_at IS NOT NULL OR "column" <> 'ready')`,
        [crewId],
      );
      return {
        maxParallel: conn.query<{ n: number | null }, [string]>(`SELECT max_parallel AS n FROM crews WHERE id = ?`).get(crewId)?.n ?? null,
        busy: busyTasks(ctx, crewId, starting),
        waiting: conn
          .query<{ id: string }, [string]>(`SELECT id FROM tasks WHERE crew_id = ? AND crew_queued_at IS NOT NULL ORDER BY crew_queued_at, id`)
          .all(crewId)
          .map((r) => r.id),
      };
    },
  }),
};
