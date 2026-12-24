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
import type { Crew, CrewInput, CrewPatch } from "../../shared/crew.ts";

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
    if (seq === readSeq) publish({ error: err instanceof Error ? err.message : String(err) });
  }
}

const byName = (a: Crew, b: Crew): number => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id);

function put(crew: Crew): Crew {
  readSeq += 1;
  publish({ crews: [...state.crews.filter((c) => c.id !== crew.id), crew].sort(byName) });
  return crew;
}

export const createCrew = async (input: CrewInput): Promise<Crew> => put(await api.createCrew(input));
export const updateCrew = async (id: string, patch: CrewPatch): Promise<Crew> => put(await api.updateCrew(id, patch));

export async function deleteCrew(id: string): Promise<void> {
  await api.deleteCrew(id);
  readSeq += 1;
  publish({ crews: state.crews.filter((c) => c.id !== id) });
}

/** The projects, archived ones too, by name. The first mount reads them; the
 *  command line can change them as well, so coming back to the window does. */
export function useCrews(enabled = true): CrewsState {
  const [, bump] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const listener = () => bump((n) => n + 1);
    subscribers.add(listener);
    void refreshCrews();
    const onFocus = () => void refreshCrews();
    window.addEventListener("focus", onFocus);
    return () => {
      subscribers.delete(listener);
      window.removeEventListener("focus", onFocus);
    };
  }, [enabled]);
  return state;
}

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

/** The groups of the Tasks panel: what may need the person first. */
export const TASK_GROUPS: readonly ColumnId[] = ["blocked", "review", "running", "ready", "backlog", "done"];

export interface CrewActivity {
  running: number;
  /** Something in it waits for the person: a question, a block or a review. */
  attention: boolean;
}

/** The activity of every project, keyed by its id; `null` holds the tasks
 *  without one. Hidden pipeline steps speak through their parent. */
export function crewActivity(tasks: readonly Task[]): Map<string | null, CrewActivity> {
  const out = new Map<string | null, CrewActivity>();
  for (const task of tasks) {
    if (task.pipelineParentId != null || task.archivedAt != null) continue;
    const key = task.crewId ?? null;
    const entry = out.get(key) ?? { running: 0, attention: false };
    const flags = taskActionFlags(task);
    if (task.column === "running") entry.running += 1;
    if (flags.awaiting || flags.gatePending) entry.attention = true;
    out.set(key, entry);
  }
  return out;
}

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
