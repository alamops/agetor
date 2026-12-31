import { useEffect, useMemo, useRef, useState } from "react";
import { Folder, GitBranch, Pencil, Plug, Plus, TriangleAlert, Workflow, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel, fieldDescriptionId } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Notice } from "@/components/ui/notice";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { AgentIcon } from "@/components/kanban/AgentIcon";
import { SelectProjectsDialog } from "@/components/kanban/SelectProjectsDialog";
import { SkillsPicker } from "@/components/kanban/SkillsPicker";
import { useAgentProfiles } from "@/lib/agent-profiles";
import { api, ApiError } from "@/lib/api";
import { connectionSays, levelsSay } from "@/lib/connection-form";
import { useConnections } from "@/lib/connections";
import { usePipelines } from "@/lib/pipelines";
import { projectRowLabels } from "@/lib/repo-selection";
import { abbreviateHome, cn } from "@/lib/utils";
import { CREW_LIMITS, type Crew, type CrewPatch } from "../../../shared/crew.ts";
import { modelDisplayName } from "../../../shared/model-display.ts";
import type { AgentStatus, Harness } from "../../../shared/types.ts";
import { AttachDialog, type Attachable } from "./AttachDialog";
import { ConnectionDialog } from "./ConnectionDialog";

/** What a person selects for a project, before it exists as well as after. */
export type ProjectSelection = Pick<Crew, "name" | "instructions" | "folders" | "skills" | "pipelines" | "agents" | "connections"> & {
  /** Absent for a new project until Settings is read. */
  leadOff?: boolean;
};

export const EMPTY_SELECTION: ProjectSelection = { name: "", instructions: "", folders: [], skills: [], pipelines: [], agents: [], connections: [] };

interface Props {
  /** Prefix of the control ids: the dialog and the Setup tab can both be there. */
  idPrefix: string;
  value: ProjectSelection;
  /** Earlier tasks keeps its name. */
  fixedName?: boolean;
  onChange: (patch: CrewPatch) => void;
  harnesses: Harness[];
  agentStatuses: AgentStatus[];
  homeDir: string;
  /** Why the last change could not be saved, for a dialog that covers where it is said. */
  saveError?: string | null;
}

// Whether a folder is a Git repository. A yes is asked for once per window; a no can also mean that Git could not answer, so
// it is asked again with the next form.
const gitFolders = new Map<string, boolean>();

function useGitFolders(paths: readonly string[]): ReadonlyMap<string, boolean> {
  const [, bump] = useState(0);
  const key = paths.join("\n");
  useEffect(() => {
    let gone = false;
    for (const path of key ? key.split("\n") : []) {
      if (gitFolders.get(path)) continue;
      void api
        .getProjectRepoRoot(path)
        .then(() => true, (e: unknown) => (e instanceof ApiError && e.status < 500 ? false : null))
        .then((isGit) => {
          if (isGit === null) return;
          gitFolders.set(path, isGit);
          if (!gone) bump((n) => n + 1);
        });
    }
    return () => {
      gone = true;
    };
  }, [key]);
  return gitFolders;
}

/**
 * The fields of a project: the New project dialog and the Setup tab are both
 * this form (docs/architecture/crews.md#the-screen). It keeps nothing itself,
 * every change goes out through `onChange`.
 */
export function ProjectFields({ idPrefix, value, fixedName = false, onChange, harnesses, agentStatuses, homeDir, saveError = null }: Props) {
  const { pipelines, loaded: pipelinesLoaded } = usePipelines();
  const { profiles, loaded: profilesLoaded } = useAgentProfiles();
  const { connections, loaded: connectionsLoaded, error: connectionsError } = useConnections();
  const [pickingFolders, setPickingFolders] = useState(false);
  const [attaching, setAttaching] = useState<{ kind: Attachable; id: string | null } | null>(null);
  /** The MCP server that is open, or null for a new one. */
  const [connecting, setConnecting] = useState<{ id: string | null } | null>(null);
  // Connecting one takes a while, so its change is made to the list as it is then.
  const latest = useRef(value.connections);
  latest.current = value.connections;
  const paths = useMemo(() => value.folders.map((f) => f.path), [value.folders]);
  const labels = useMemo(() => projectRowLabels(paths), [paths]);
  const isGit = useGitFolders(paths);
  // Skill suggestions come from an account; the project has none of its own.
  const skillHarness = harnesses.find((h) => h.enabled)?.id ?? null;

  const save = (kind: Attachable, id: string, purpose: string | null, leadReviews: boolean) => {
    if (kind === "pipeline") {
      const others = value.pipelines.filter((p) => p.pipelineId !== id);
      const entry = { pipelineId: id, purpose, leadReviews };
      onChange({ pipelines: others.length < value.pipelines.length ? value.pipelines.map((p) => (p.pipelineId === id ? entry : p)) : [...others, entry] });
    } else {
      const others = value.agents.filter((a) => a.profileId !== id);
      const entry = { profileId: id, purpose };
      onChange({ agents: others.length < value.agents.length ? value.agents.map((a) => (a.profileId === id ? entry : a)) : [...others, entry] });
    }
  };

  return (
    <div className="space-y-4">
      <Field controlId={`${idPrefix}-name`}>
        <FieldLabel>Name</FieldLabel>
        <Input
          id={`${idPrefix}-name`}
          data-testid="project-name"
          value={value.name}
          readOnly={fixedName}
          maxLength={CREW_LIMITS.name}
          placeholder="Storefront"
          onChange={(e) => onChange({ name: e.target.value })}
        />
      </Field>

      <Field controlId={`${idPrefix}-instructions`}>
        <FieldLabel>Instructions</FieldLabel>
        <Textarea
          id={`${idPrefix}-instructions`}
          data-testid="project-instructions"
          value={value.instructions}
          maxLength={CREW_LIMITS.instructions}
          rows={4}
          placeholder="What everyone who works on this project should know."
          onChange={(e) => onChange({ instructions: e.target.value })}
          dictate="prose"
        />
      </Field>

      <Field controlId={`${idPrefix}-orchestrator`}>
        <div className="flex items-center justify-between gap-4">
          <FieldLabel>Orchestrator</FieldLabel>
          <Switch
            id={`${idPrefix}-orchestrator`}
            data-testid="project-orchestrator"
            checked={!value.leadOff}
            onCheckedChange={(on) => onChange({ leadOff: !on })}
            aria-describedby={fieldDescriptionId(`${idPrefix}-orchestrator`)}
          />
        </div>
        <FieldDescription>
          {value.leadOff
            ? "Off: the project shows a board. You create the tasks and move them yourself."
            : "On: you talk to it, and it prepares the tasks. Turn it off to work on a board instead."}
        </FieldDescription>
      </Field>

      <Section title="Repositories and folders" action="Add" testId="project-folders" onAction={() => setPickingFolders(true)} empty="No folders yet. Tasks need at least one.">
        {value.folders.map((folder, i) => {
          const git = isGit.get(folder.path);
          return (
            <Row
              key={folder.path}
              icon={git === false ? <Folder className="size-4" /> : <GitBranch className="size-4" />}
              title={labels[i]!}
              detail={abbreviateHome(folder.path, homeDir)}
              mono
              note={git === false ? "Reference only" : (folder.base ?? "Current branch")}
              noteTitle={git === false ? "Not a Git repository: tasks can read it, and work elsewhere" : "The branch new tasks start from"}
              removeLabel={`Take ${labels[i]} out of the project`}
              onRemove={() => onChange({ folders: value.folders.filter((f) => f.path !== folder.path) })}
            />
          );
        })}
      </Section>

      <div className="space-y-1.5">
        <span className="block text-xs font-medium text-muted-foreground">Skills</span>
        <SkillsPicker value={value.skills} onChange={(skills) => onChange({ skills })} harnessId={skillHarness} />
      </div>

      <Section title="MCP servers" action="Connect" testId="project-connections" onAction={() => setConnecting({ id: null })} empty="None connected. Connect Slack, Jira, a database or another service, and every agent here can use it."
        hint="Agents also keep the MCP servers you set up in their harness yourself. Tasks on Gemini have only those.">
        {value.connections.map((entry) => {
          const connection = connections.find((c) => c.id === entry.connectionId);
          const says = connection && connectionSays(connection);
          const name = connection?.name ?? (connectionsLoaded ? "Removed MCP server" : "…");
          return (
            <Row
              key={entry.connectionId}
              icon={<Plug className="size-4" />}
              title={name}
              detail={(connection && connection.state !== "ready" && connection.problem) || levelsSay(entry)}
              note={says?.text}
              noteTone={says && says.tone !== "ready" && connection?.state !== "new" ? says.tone : undefined}
              editLabel={`What agents may do with ${name}`}
              onEdit={connection && (() => setConnecting({ id: entry.connectionId }))}
              removeLabel={`Take ${name} out of the project`}
              onRemove={() => onChange({ connections: value.connections.filter((c) => c.connectionId !== entry.connectionId) })}
            />
          );
        })}
      </Section>
      {!connectionsLoaded && connectionsError && <Notice tone="danger">Your MCP servers can't be read: {connectionsError}</Notice>}

      <Section title="Pipelines" action="Attach" testId="project-pipelines" onAction={() => setAttaching({ kind: "pipeline", id: null })} empty="No pipelines attached.">
        {value.pipelines.map((entry) => {
          const pipeline = pipelines.find((p) => p.id === entry.pipelineId);
          const steps = pipeline?.graph.steps.length ?? 0;
          return (
            <Row
              key={entry.pipelineId}
              icon={<Workflow className="size-4" />}
              title={pipeline?.name ?? (pipelinesLoaded ? "Deleted pipeline" : "…")}
              detail={(entry.purpose ?? pipeline?.purpose ?? "").trim() || pipeline?.description || "Doesn't say what it's for yet"}
              note={pipeline ? `${steps} step${steps === 1 ? "" : "s"}` : undefined}
              onEdit={pipeline && (() => setAttaching({ kind: "pipeline", id: entry.pipelineId }))}
              removeLabel={`Detach ${pipeline?.name ?? "the pipeline"}`}
              onRemove={() => onChange({ pipelines: value.pipelines.filter((p) => p.pipelineId !== entry.pipelineId) })}
            />
          );
        })}
      </Section>

      <Section title="Agents" action="Attach" testId="project-agents" onAction={() => setAttaching({ kind: "agent", id: null })} empty="No Agents attached.">
        {value.agents.map((entry) => {
          const profile = profiles.find((p) => p.id === entry.profileId);
          const harness = harnesses.find((h) => h.id === profile?.harness);
          return (
            <Row
              key={entry.profileId}
              icon={harness ? <AgentIcon kind={harness.kind} className="size-4" /> : <TriangleAlert className="size-4 text-warning" />}
              title={profile?.name ?? (profilesLoaded ? "Deleted Agent" : "…")}
              detail={(entry.purpose ?? profile?.purpose ?? "").trim() || "Doesn't say what it's for yet"}
              note={profile && harness ? `${harness.label} · ${modelDisplayName(harness.kind, profile.model)}` : undefined}
              onEdit={profile && (() => setAttaching({ kind: "agent", id: entry.profileId }))}
              removeLabel={`Detach ${profile?.name ?? "the Agent"}`}
              onRemove={() => onChange({ agents: value.agents.filter((a) => a.profileId !== entry.profileId) })}
            />
          );
        })}
      </Section>

      <SelectProjectsDialog
        open={pickingFolders}
        onClose={() => setPickingFolders(false)}
        description="Tasks of this project may work on what you select. The branch is where they start from."
        value={value.folders.map((f) => ({ path: f.path, root: null, ...(f.base ? { baseRef: f.base } : {}) }))}
        onSave={(next) => onChange({ folders: next.map((r) => ({ path: r.path, base: r.baseRef?.trim() || null })) })}
      />
      {connecting && (
        <ConnectionDialog
          id={connecting.id}
          value={value.connections}
          saveError={saveError}
          onChange={(edit) => {
            latest.current = edit(latest.current);
            onChange({ connections: latest.current });
          }}
          onClose={() => setConnecting(null)}
        />
      )}
      {attaching && (
        <AttachDialog
          kind={attaching.kind}
          id={attaching.id}
          purpose={
            attaching.kind === "pipeline"
              ? (value.pipelines.find((p) => p.pipelineId === attaching.id)?.purpose ?? null)
              : (value.agents.find((a) => a.profileId === attaching.id)?.purpose ?? null)
          }
          pipelines={attaching.id ? pipelines : pipelines.filter((p) => !value.pipelines.some((e) => e.pipelineId === p.id))}
          profiles={profiles}
          selectable={profiles.filter((p) => !value.agents.some((e) => e.profileId === p.id))}
          harnesses={harnesses}
          agentStatuses={agentStatuses}
          onClose={() => setAttaching(null)}
          leadReviews={value.pipelines.find((p) => p.pipelineId === attaching.id)?.leadReviews ?? false}
          onSave={(id, purpose, leadReviews) => {
            save(attaching.kind, id, purpose, leadReviews);
            setAttaching(null);
          }}
        />
      )}
    </div>
  );
}

export function Section({ title, action, onAction, empty, hint, testId, children }: {
  title: string;
  hint?: string;
  action: string;
  onAction: () => void;
  empty: string;
  testId: string;
  children: React.ReactNode[];
}) {
  return (
    <section aria-label={title} data-testid={testId} className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
        <Button type="button" size="sm" variant="outline" onClick={onAction} aria-label={`${action} ${title.startsWith("MCP") ? title : title.toLowerCase()}`}>
          <Plus className="size-3.5" aria-hidden /> {action}
        </Button>
      </div>
      {children.length === 0 ? (
        <p className="rounded-md border border-dashed border-border px-3 py-2.5 text-xs text-muted-foreground">{empty}</p>
      ) : (
        <ul className="divide-y divide-border rounded-md border border-border">{children}</ul>
      )}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </section>
  );
}

function Row({ icon, title, detail, mono = false, note, noteTitle, noteTone, onEdit, editLabel = `What ${title} is for`, removeLabel, onRemove }: {
  icon: React.ReactNode;
  title: string;
  detail: string;
  mono?: boolean;
  note?: string;
  noteTitle?: string;
  noteTone?: "waits" | "wrong";
  onEdit?: () => void;
  editLabel?: string;
  removeLabel: string;
  onRemove: () => void;
}) {
  return (
    <li className="flex items-center gap-2.5 px-3 py-2">
      <span aria-hidden className="shrink-0 text-muted-foreground">{icon}</span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm" title={title}>{title}</p>
        <p className={mono ? "truncate font-mono text-2xs text-muted-foreground" : "truncate text-xs text-muted-foreground"} title={detail}>{detail}</p>
      </div>
      {note && <span className={cn("max-w-[45%] shrink-0 truncate text-xs", noteTone === "wrong" ? "text-danger" : noteTone === "waits" ? "text-warning" : "text-muted-foreground")} title={noteTitle ?? note}>{note}</span>}
      {onEdit && (
        <Button type="button" size="icon" variant="ghost" className="size-7 shrink-0" aria-label={editLabel} title={editLabel} onClick={onEdit}>
          <Pencil className="size-3.5" aria-hidden />
        </Button>
      )}
      <Button type="button" size="icon" variant="ghost" className="size-7 shrink-0" aria-label={removeLabel} title={removeLabel} onClick={onRemove}>
        <X className="size-3.5" aria-hidden />
      </Button>
    </li>
  );
}
