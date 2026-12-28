/**
 * The webview's side of v2 projects ("crews" in code, docs/architecture/crews.md):
 * the one cached list every project surface reads, the editor state behind the
 * Setup tab, and what the project screen derives from the task list. The pure
 * functions have no React in them, so `crews.test.ts` runs without a DOM.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import type { RepoSelection } from "./repo-selection";
import { taskActionFlags } from "./task-card-actions";
import { defaultModeForHarness, type AgentProfile, type ColumnId, type Harness, type Pipeline, type Task } from "../../shared/types.ts";
import { heldFor } from "../../shared/crew-lead.ts";
import { duplicateAgentName } from "../../shared/duplicate-name.ts";
import { CREW_LIMITS, crewForFolders, EARLIER_TASKS_ID, leadRests, type Crew, type CrewAction, type CrewInput, type CrewPatch } from "../../shared/crew.ts";

// ---------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------

interface CrewsState {
  crews: Crew[];
  loaded: boolean;
  error: string | null;
}

let state: CrewsState = { crews: [], loaded: false, error: null };
const subscribers = new Set<() => void>();
// Only the newest read may publish, and none that began before a write: its
// answer could undo what the write just showed.
let readSeq = 0;
const RETRY_MS = 2_000;

function publish(next: Partial<CrewsState>): void {
  state = { ...state, ...next };
  for (const fn of subscribers) fn();
}

export async function refreshCrews(): Promise<void> {
  const seq = ++readSeq;
  try {
    const crews = await api.listCrews();
    if (seq === readSeq) publish({ crews, loaded: true, error: null });
  } catch (err) {
    if (seq !== readSeq) return;
    publish({ error: err instanceof Error ? err.message : String(err) });
    // Nothing on the screen works without the first read, and a later one was asked for because something changed.
    if (subscribers.size > 0) setTimeout(() => {
      if (seq === readSeq) void refreshCrews();
    }, RETRY_MS);
  }
}

/** Earlier tasks comes after the ones the user made. */
const byName = (a: Crew, b: Crew): number =>
  Number(a.id === EARLIER_TASKS_ID) - Number(b.id === EARLIER_TASKS_ID) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id);

export const crewNow = (id: string | null): Crew | undefined => state.crews.find((c) => c.id === id);

/** Show a project as the server just answered with it. */
export function putCrew(crew: Crew): Crew {
  readSeq += 1;
  publish({ crews: [...state.crews.filter((c) => c.id !== crew.id), crew].sort(byName) });
  return crew;
}

export const createCrew = async (input: CrewInput): Promise<Crew> => putCrew(await api.createCrew(input));
export const updateCrew = async (id: string, patch: CrewPatch): Promise<Crew> => putCrew(await api.updateCrew(id, patch));

/** What a new project made from `crew` starts with: its selection and its settings, under a free name. What happened in
 *  it stays there: its notes, whom it trusts, and what its orchestrator did or waits for. A new setting comes along by itself. */
export function crewCopy(crew: Crew, names: readonly string[] = state.crews.map((c) => c.name)) {
  const { id, notes, leadNext, leadStarts, pausedAt, outside, actions, trustedAuthors, createdAt, updatedAt, archivedAt, ...kept } = crew;
  return { ...kept, name: duplicateAgentName(crew.name, names, CREW_LIMITS.name) } satisfies CrewInput;
}

export const trustOutside = async (id: string, what: { ids?: string[]; authors?: string[] }): Promise<Crew> => putCrew(await api.trustCrewOutside(id, what));
/** For something in Git `text` is the user's own version, and `always` allows its kind from now on. */
export const decideAction = async (id: string, actionId: string, decision: { allow: boolean; text?: string; always?: boolean }): Promise<Crew> =>
  putCrew(await api.decideCrewAction(id, actionId, decision));

export async function deleteCrew(id: string): Promise<void> {
  await api.deleteCrew(id);
  readSeq += 1;
  publish({ crews: state.crews.filter((c) => c.id !== id) });
}

/** The projects, archived ones too, by name. The first mount reads them; the
 *  command line can change them as well, so coming back to the window does. */
export function useCrews(): CrewsState {
  const [, bump] = useState(0);
  useEffect(() => {
    const listener = () => bump((n) => n + 1);
    subscribers.add(listener);
    void refreshCrews();
    const onFocus = () => void refreshCrews();
    window.addEventListener("focus", onFocus);
    return () => {
      subscribers.delete(listener);
      window.removeEventListener("focus", onFocus);
    };
  }, []);
  return state;
}

// ---------------------------------------------------------------------------
// The open project
// ---------------------------------------------------------------------------

/** Where the open project is remembered, so a restart opens on it. */
const LAST_PROJECT_KEY = "agetor:lastProject";
/** Undefined until one was opened. */
let lastProject: string | undefined;

export function readLastProject(): { kind: "project"; crewId?: string } {
  try {
    const saved = globalThis.localStorage?.getItem(LAST_PROJECT_KEY);
    if (saved) lastProject = saved;
  } catch {
    // No storage: the first project opens.
  }
  return { kind: "project", crewId: lastProject };
}

export function writeLastProject(id: string | undefined): void {
  lastProject = id;
  try {
    if (id === undefined) globalThis.localStorage?.removeItem(LAST_PROJECT_KEY);
    else globalThis.localStorage?.setItem(LAST_PROJECT_KEY, id);
  } catch {
    // Best effort.
  }
}

/** The project to show for the one that was asked for: the first when none was,
 *  or when it is gone. Null: there is none yet. App remembers the answer, so the
 *  screen doesn't move when another project becomes the first. */
export function crewToOpen(crews: readonly Crew[], wanted: string | undefined): Crew | null {
  return crews.find((c) => c.id === wanted) ?? crews.find((c) => c.archivedAt === null) ?? null;
}

/** The project of a task started from a dialog that knows only its folders; none is Earlier tasks. */
export const crewIdForFolders = (dirs: readonly string[]): string | undefined =>
  crewForFolders(state.crews, dirs, lastProject ?? null)?.id;

// ---------------------------------------------------------------------------
// The Setup tab's editor
// ---------------------------------------------------------------------------

const TEXT_SAVE_MS = 700;

/** What is worth sending: a name that is empty for now waits until it isn't. */
export function sendablePatch(patch: CrewPatch): CrewPatch {
  if (patch.name === undefined || patch.name.trim()) return patch;
  const { name: _empty, ...rest } = patch;
  return rest;
}

/** The edits still to be saved after `sent` was answered: a field changed again
 *  meanwhile stays. A refused list is dropped, so the screen shows what is
 *  saved; refused text stays, because the person wrote it. */
export function remainingPatch(pending: CrewPatch, sent: CrewPatch, saved: boolean): CrewPatch {
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(pending)) {
    if (value !== sent[key as keyof CrewPatch]) rest[key] = value;
    else if (!saved && typeof value === "string") rest[key] = value;
  }
  return rest as CrewPatch;
}

/**
 * Edits of one project, saved as they are made: text shortly after the last
 * key, everything else at once, and whatever is left when the editor closes.
 * One save at a time, so an older one can't land over a newer.
 * Mount it under `key={crew.id}`.
 */
export function useCrewEditor(crew: Crew): {
  value: Crew;
  change: (patch: CrewPatch) => void;
  saving: boolean;
  error: string | null;
} {
  const [pending, setPending] = useState<CrewPatch>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pendingRef = useRef(pending);
  const chain = useRef<Promise<void>>(Promise.resolve());
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const id = crew.id;

  const setAll = useCallback((next: CrewPatch) => {
    pendingRef.current = next;
    setPending(next);
  }, []);
  const flush = useCallback((): void => {
    clearTimeout(timer.current);
    chain.current = chain.current.then(async () => {
      const sent = sendablePatch(pendingRef.current);
      if (Object.keys(sent).length === 0) return;
      setSaving(true);
      try {
        await updateCrew(id, sent);
        setAll(remainingPatch(pendingRef.current, sent, true));
        setError(null);
      } catch (err) {
        setAll(remainingPatch(pendingRef.current, sent, false));
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setSaving(false);
      }
    });
  }, [id, setAll]);
  const change = useCallback((patch: CrewPatch) => {
    setAll({ ...pendingRef.current, ...patch });
    clearTimeout(timer.current);
    if (Object.values(patch).every((v) => typeof v === "string")) timer.current = setTimeout(flush, TEXT_SAVE_MS);
    else flush();
  }, [flush, setAll]);
  useEffect(() => flush, [flush]);

  return { value: { ...crew, ...pending } as Crew, change, saving, error };
}

// ---------------------------------------------------------------------------
// What a project's tasks say
// ---------------------------------------------------------------------------

/** What waits in a project for an OK that can be given there: while its orchestrator is off, only what its tasks want to
 *  do in Git and what strangers wrote to them. */
export const openActions = (crew: Crew): CrewAction[] =>
  crew.leadOff ? crew.actions.filter((a) => (a.git || a.comments) && !a.byLead) : crew.actions;

/** Whether the orchestrator decides the reviews of this task's pipeline now, as `leadReviews` in `db-core/crews.ts` says it:
 *  not while it rests, was never spoken to, or the person has to trust something first. */
export const leadDecides = (crew: Crew, lead: Task | null | undefined, task: Task): boolean =>
  !leadRests(crew) && crew.pausedAt === null && crew.outside.length === 0
  && crew.pipelines.some((p) => p.pipelineId === task.pipelineId && p.leadReviews)
  && lead?.hasOpenableRun === true;

/** The groups of the Tasks panel: what may need the person first. */
export const TASK_GROUPS: readonly ColumnId[] = ["blocked", "review", "running", "ready", "backlog", "done"];

export interface CrewActivity {
  running: number;
  /** Something in it waits for the person: a question, a block, a review or an OK. */
  attention: boolean;
  /** The orchestrator wrote something nobody has seen yet. */
  reply: boolean;
}

/** The activity of every project, keyed by its id. Hidden pipeline steps speak through their parent. The
 *  orchestrator is no task: it can wait for the person, but isn't counted.
 *  `shownLead` is the one whose chat is on the screen: its replies are seen. A review its orchestrator decides, by `crews`, waits for nobody. */
export function crewActivity(tasks: readonly Task[], shownLead: string | null = null, crews: readonly Crew[] = []): Map<string, CrewActivity> {
  const out = new Map<string, CrewActivity>();
  for (const task of tasks) {
    if (task.pipelineParentId != null || task.archivedAt != null) continue;
    const lead = task.crewLeadOf != null;
    const key = task.crewLeadOf ?? task.crewId;
    if (!key) continue;
    const entry = out.get(key) ?? { running: 0, attention: false, reply: false };
    const flags = taskActionFlags(task);
    if (task.column === "running" && !lead) entry.running += 1;
    if (lead && task.unread && task.id !== shownLead) entry.reply = true;
    const crew = flags.gatePending ? crews.find((c) => c.id === key) : undefined;
    if (flags.awaiting || heldFor(task) || (flags.gatePending && !(crew && leadDecides(crew, tasks.find((t) => t.crewLeadOf === key), task)))) entry.attention = true;
    out.set(key, entry);
  }
  return out;
}

/** The tasks of one project. */
export const crewTasks = (tasks: readonly Task[], crewId: string | null | undefined): Task[] => tasks.filter((t) => (t.crewId ?? null) === crewId);

/** The place in line, from 1, of every task that waits for a free place. */
export function queuePlaces(tasks: readonly Task[]): Map<string, number> {
  const lines = new Map<string, Task[]>();
  for (const task of tasks) {
    if (!task.crewId || task.crewQueuedAt == null) continue;
    lines.set(task.crewId, [...(lines.get(task.crewId) ?? []), task]);
  }
  const places = new Map<string, number>();
  for (const line of lines.values()) {
    line.sort((a, b) => a.crewQueuedAt! - b.crewQueuedAt! || (a.id < b.id ? -1 : 1));
    line.forEach((task, i) => places.set(task.id, i + 1));
  }
  return places;
}

// ---------------------------------------------------------------------------
// A new task in a project
// ---------------------------------------------------------------------------

/** The project's folders as the New task form selects them. */
export const crewFolderChoices = (crew: Crew): RepoSelection[] =>
  crew.folders.map((f) => ({ path: f.path, root: null, ...(f.base ? { baseRef: f.base } : {}) }));

/** What the New task form starts on: what was selected last, as far as the
 *  project still has it, else its first folder. */
export function startSelection(crew: Crew | null, last: readonly RepoSelection[]): RepoSelection[] {
  if (crew === null) return [...last];
  const kept = last.filter((r) => crew.folders.some((f) => f.path === r.path));
  return kept.length > 0 ? kept : crewFolderChoices(crew).slice(0, 1);
}

/** The same items, those that match in front, each part in its old order. */
export function listedFirst<T>(items: readonly T[], isFirst: (item: T) => boolean): T[] {
  return [...items.filter(isFirst), ...items.filter((item) => !isFirst(item))];
}

// ---------------------------------------------------------------------------
// "Stops for you"
// ---------------------------------------------------------------------------

export interface AgentStops {
  /** It asks before each action. */
  asks: boolean;
  /** Its harness is gone, off or signed out. */
  cannotRun: boolean;
}

/** What would make this Agent wait for the person. `signedOut` holds the ids of
 *  the harnesses that are known to be signed out. */
export function agentStops(profile: AgentProfile, harnesses: readonly Harness[], signedOut: ReadonlySet<string>): AgentStops {
  const harness = harnesses.find((h) => h.id === profile.harness);
  const mode = profile.mode ?? (harness ? defaultModeForHarness(harness) : null);
  return { asks: mode === "ask", cannotRun: !harness || !harness.enabled || signedOut.has(harness.id) };
}

export interface PipelineStops {
  /** Steps where a person decides. */
  human: string[];
  /** Steps whose Agent asks before each action. */
  asks: string[];
  /** Steps with no Agent, or one that can't run now. */
  cannotRun: string[];
}

/** The steps of a pipeline that would stop a task until a person acts, by name. */
export function pipelineStops(
  pipeline: Pipeline,
  profiles: readonly AgentProfile[],
  harnesses: readonly Harness[],
  signedOut: ReadonlySet<string>,
): PipelineStops {
  const stops: PipelineStops = { human: [], asks: [], cannotRun: [] };
  for (const step of pipeline.graph.steps) {
    if (step.type === "human") {
      stops.human.push(step.name);
      continue;
    }
    const profile = profiles.find((p) => p.id === step.agentProfileId);
    const agent = profile ? agentStops(profile, harnesses, signedOut) : { asks: false, cannotRun: true };
    if (agent.cannotRun) stops.cannotRun.push(step.name);
    else if (agent.asks) stops.asks.push(step.name);
  }
  return stops;
}
