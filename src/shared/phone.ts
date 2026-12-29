/**
 * What a paired phone reads besides the rows every client gets (docs/architecture/remote-gateway.md, "Managing from a phone"). The choices come with
 * their words, so the phone holds no copy of a table. Written out, because the JSON Schemas are generated from here and the generator can't read `Crew`.
 */
import { CREW_CUSTOM_PIPELINES, type Crew, type CrewAutonomy, type CrewCustomPipelines } from "./crew.ts";
import { CREW_FOLLOW, FOLLOW_TEXT } from "./crew-follow.ts";
import { GIT_GRANT_LEVELS, GIT_GRANT_TEXT, GIT_GRANTS, GIT_LEVEL_LABEL } from "./crew-git.ts";

export interface PhoneChoice {
  id: string;
  label: string;
  hint: string | null;
}

/** One thing its agents may do on a Git host. */
export interface PhoneGitSwitch extends PhoneChoice {
  /** The id of the chosen level. */
  level: string;
  levels: PhoneChoice[];
}

/** A project as its settings show it: `GET /crews/:id` for a phone. A change is `PATCH /crews/:id`, as for every client. */
export interface PhoneProjectSetup {
  id: string;
  name: string;
  instructions: string;
  folders: { path: string; base: string | null }[];
  skills: string[];
  pipelines: { pipelineId: string; purpose: string | null; leadReviews: boolean }[];
  agents: { profileId: string; purpose: string | null }[];
  notes: { id: string; text: string; byLead: boolean; updatedAt: number }[];
  leadOff: boolean;
  autonomy: CrewAutonomy;
  customPipelines: CrewCustomPipelines;
  maxParallel: number | null;
  maxStarts: number | null;
  maxRetries: number | null;
  maxAgents: number | null;
  maxRounds: number | null;
  quotaReserve: number | null;
  git: PhoneGitSwitch[];
  follow: string;
  followChoices: PhoneChoice[];
  /** Texts from outside that wait for the user's trust. */
  outside: { id: string; label: string; url: string | null; authors: string[] }[];
  updatedAt: number;
  archivedAt: number | null;
}

export function phoneProjectSetup(crew: Crew): PhoneProjectSetup {
  const { id, name, instructions, skills, leadOff, autonomy, customPipelines, maxParallel, maxStarts, maxRetries, maxAgents, maxRounds, quotaReserve } = crew;
  return {
    id, name, instructions, skills, leadOff, autonomy, customPipelines: CREW_CUSTOM_PIPELINES.includes(customPipelines) ? customPipelines : "off",
    maxParallel, maxStarts, maxRetries, maxAgents, maxRounds, quotaReserve,
    folders: crew.folders.map((f) => ({ path: f.path, base: f.base })),
    pipelines: crew.pipelines.map((p) => ({ pipelineId: p.pipelineId, purpose: p.purpose, leadReviews: p.leadReviews })),
    agents: crew.agents.map((a) => ({ profileId: a.profileId, purpose: a.purpose })),
    notes: crew.notes.map((n) => ({ id: n.id, text: n.text, byLead: n.byLead, updatedAt: n.updatedAt })),
    git: GIT_GRANTS.map((g) => ({
      id: g, label: GIT_GRANT_TEXT[g].label, hint: GIT_GRANT_TEXT[g].what, level: crew.git[g],
      levels: GIT_GRANT_LEVELS[g].map((l) => ({ id: l, label: GIT_LEVEL_LABEL[l], hint: null })),
    })),
    follow: crew.follow,
    followChoices: CREW_FOLLOW.map((f) => ({ id: f, label: FOLLOW_TEXT[f].label, hint: FOLLOW_TEXT[f].what })),
    outside: crew.outside.map((o) => ({ id: o.id, label: o.label, url: o.url, authors: o.authors.map((a) => a.name) })),
    updatedAt: crew.updatedAt, archivedAt: crew.archivedAt,
  };
}

export interface LaunchMode extends PhoneChoice {
  /** An agent in it works without asking first. */
  runsWithoutAsking: boolean;
}

export interface LaunchModel extends PhoneChoice {
  efforts: PhoneChoice[];
  /** Empty: it has one speed. */
  speeds: PhoneChoice[];
  defaultEffort: string | null;
}

/** An account of a coding agent, how it is doing, and what a task can choose on it. */
export interface LaunchHarness {
  id: string;
  kind: string;
  label: string;
  /** It comes with Agetor: it can be turned off, not renamed. */
  builtIn: boolean;
  enabled: boolean;
  installed: boolean;
  /** null: its program doesn't say. */
  loggedIn: boolean | null;
  version: string | null;
  /** Why it can't be used, in words. */
  problem: string | null;
  account: string | null;
  /** The name of the group of accounts it takes turns in. */
  stack: string | null;
  /** null: it has no such switch. */
  profileMcpServers: boolean | null;
  modes: LaunchMode[];
  defaultMode: string;
  models: LaunchModel[];
  defaultModel: string;
}

/** `GET /launch-options`. */
export interface LaunchOptions {
  harnesses: LaunchHarness[];
  /** The one a new task starts with. */
  defaultHarness: string | null;
  /** Whether a new project starts with its orchestrator. */
  newProjectsHaveLead: boolean;
}

/** `GET /projects/browse`: the folders in a folder. */
export interface FolderListing {
  path: string;
  /** null at the top. */
  parent: string | null;
  isRepository: boolean;
  folders: string[];
  /** There are more than it lists. */
  more: boolean;
}
