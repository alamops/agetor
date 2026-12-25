import { useState } from "react";
import { Folder, FolderKanban, History, Plus, Workflow } from "lucide-react";
import { AgentIcon } from "@/components/kanban/AgentIcon";
import { Disclosure } from "@/components/ui/disclosure";
import { useAgentProfiles } from "@/lib/agent-profiles";
import type { CrewActivity } from "@/lib/crews";
import { PROJECTS_PANEL_COLLAPSED_KEY, readCollapsed, writeCollapsed } from "@/lib/panel-collapse";
import { usePipelines } from "@/lib/pipelines";
import { projectRowLabels } from "@/lib/repo-selection";
import { cn } from "@/lib/utils";
import { EARLIER_TASKS_NAME, type Crew } from "../../../shared/crew.ts";
import type { Harness } from "../../../shared/types.ts";
import { PanelEdgeToggle } from "./PanelEdgeToggle";

interface Props {
  /** Every project, by name. */
  crews: Crew[];
  /** The open one; null is the view of the tasks without a project, undefined
   *  while the projects are being read. */
  selectedId: string | null | undefined;
  activity: ReadonlyMap<string | null, CrewActivity>;
  harnesses: Harness[];
  onSelect: (id: string | null) => void;
  onNew: () => void;
}

/** The left side of the project screen: every project, and what the open one
 *  is made of. The selection is changed in the project's Setup tab. */
export function ProjectSidebar({ crews, selectedId, activity, harnesses, onSelect, onNew }: Props) {
  const [collapsed, setCollapsed] = useState(() => readCollapsed(PROJECTS_PANEL_COLLAPSED_KEY));
  const crew = crews.find((c) => c.id === selectedId) ?? null;
  const archived = crews.filter((c) => c.archivedAt !== null);
  const [showArchived, setShowArchived] = useState(false);
  const row = (c: Crew) => (
    <ProjectRow key={c.id} name={c.name} icon={FolderKanban} selected={c.id === selectedId} activity={activity.get(c.id)} waits={c.actions.length > 0} onClick={() => onSelect(c.id)} />
  );
  const toggle = () => {
    writeCollapsed(PROJECTS_PANEL_COLLAPSED_KEY, !collapsed);
    setCollapsed(!collapsed);
  };
  return (
    <aside
      data-testid="projects-panel"
      aria-label="Projects"
      className={cn("relative flex h-full shrink-0 flex-col border-r border-border/60 bg-card text-card-foreground", collapsed ? "w-11" : "w-60")}
    >
      <PanelEdgeToggle side="left" collapsed={collapsed} name="projects panel" onToggle={toggle} />
      {collapsed ? (
        <button
          type="button"
          onClick={toggle}
          className="mx-auto rounded-md px-1 py-5 text-2xs font-semibold tracking-wide text-muted-foreground transition-colors [writing-mode:vertical-rl] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          Projects
        </button>
      ) : (
        <>
          <h2 className="flex h-11 shrink-0 items-center border-b border-border/60 px-4 text-sm font-semibold">Projects</h2>
          <nav aria-label="Projects" className="min-h-0 flex-1 space-y-5 overflow-y-auto px-3 py-3">
            <ul className="space-y-0.5">
              {crews.filter((c) => c.archivedAt === null).map(row)}
              {/* Only while there is something in it: a new user never sees it. */}
              {(activity.has(null) || (selectedId === null && crews.length > 0)) && (
                <ProjectRow name={EARLIER_TASKS_NAME} icon={History} selected={selectedId === null} activity={activity.get(null)} onClick={() => onSelect(null)} />
              )}
              <li>
                <button type="button" onClick={onNew} data-testid="new-project" className={cn(ROW, "text-muted-foreground")}>
                  <Plus className="size-4 shrink-0" aria-hidden /> New project
                </button>
              </li>
            </ul>
            {archived.length > 0 && (
              <Disclosure open={showArchived || crew?.archivedAt != null} onOpenChange={setShowArchived} label="Archived" note={String(archived.length)}>
                <ul className="space-y-0.5">{archived.map(row)}</ul>
              </Disclosure>
            )}
            {crew && <Selection crew={crew} harnesses={harnesses} />}
          </nav>
        </>
      )}
    </aside>
  );
}

const ROW =
  "flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-sm transition-colors hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function ProjectRow({ name, icon: Icon, selected, activity, waits = false, onClick }: {
  name: string;
  icon: typeof FolderKanban;
  selected: boolean;
  activity: CrewActivity | undefined;
  /** Its orchestrator asks for an OK. */
  waits?: boolean;
  onClick: () => void;
}) {
  return (
    <li>
      <button type="button" data-testid="project-row" aria-current={selected ? "page" : undefined} title={name} onClick={onClick} className={cn(ROW, selected && "bg-accent font-medium")}>
        <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 truncate">{name}</span>
        {waits || activity?.attention ? (
          <span role="img" aria-label="Waits for you" title="Something in it waits for you" className="size-2 shrink-0 rounded-full bg-warning" />
        ) : activity?.reply && (
          <span role="img" aria-label="New reply" title="The orchestrator wrote to you" className="size-2 shrink-0 rounded-full bg-info" />
        )}
        {(activity?.running ?? 0) > 0 && (
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground" title={`${activity!.running} running`}>
            {activity!.running}
            <span className="sr-only"> running</span>
          </span>
        )}
      </button>
    </li>
  );
}

function Selection({ crew, harnesses }: { crew: Crew; harnesses: Harness[] }) {
  const { pipelines } = usePipelines();
  const { profiles } = useAgentProfiles();
  const labels = projectRowLabels(crew.folders.map((f) => f.path));
  const agents = crew.agents.flatMap(({ profileId }) => profiles.find((p) => p.id === profileId) ?? []);
  return (
    <div data-testid="project-selection" className="space-y-4">
      <Group title="Repos and folders">
        {crew.folders.map((f, i) => <Item key={f.path} icon={<Folder className="size-3.5" />} title={f.path}>{labels[i]}</Item>)}
      </Group>
      <Group title="Skills">
        {crew.skills.map((skill) => <Item key={skill} mono>/{skill}</Item>)}
      </Group>
      <Group title="Pipelines">
        {crew.pipelines.flatMap(({ pipelineId }) => {
          const pipeline = pipelines.find((p) => p.id === pipelineId);
          return pipeline ? [<Item key={pipelineId} icon={<Workflow className="size-3.5" />}>{pipeline.name}</Item>] : [];
        })}
      </Group>
      <Group title="Agents">
        {agents.map((p) => (
          <Item key={p.id} icon={<AgentIcon kind={harnesses.find((h) => h.id === p.harness)?.kind ?? "claude-code"} className="size-3.5" />}>{p.name}</Item>
        ))}
      </Group>
    </div>
  );
}

function Group({ title, children }: { title: string; children: React.ReactNode[] }) {
  if (children.length === 0) return null;
  return (
    <section aria-label={title} className="space-y-1 px-2">
      <h3 className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">{title}</h3>
      <ul className="space-y-1">{children}</ul>
    </section>
  );
}

function Item({ icon, mono = false, title, children }: { icon?: React.ReactNode; mono?: boolean; title?: string; children: React.ReactNode }) {
  return (
    <li className={cn("flex min-w-0 items-center gap-2 text-xs", mono && "font-mono text-2xs")} title={title}>
      {icon && <span aria-hidden className="shrink-0 text-muted-foreground">{icon}</span>}
      <span className="min-w-0 truncate">{children}</span>
    </li>
  );
}
