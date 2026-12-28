import { useRef, useState } from "react";
import { Bot, FolderCog, Gauge, GitBranch, GitPullRequest, Globe, type LucideIcon } from "lucide-react";
import { ExportBundleDialog } from "@/components/bundle";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm";
import { Notice } from "@/components/ui/notice";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { deleteCrew } from "@/lib/crews";
import { cn } from "@/lib/utils";
import type { BundleSelection } from "../../../shared/bundle.ts";
import { CREW_LIMITS, EARLIER_TASKS_ID, EARLIER_TASKS_NAME, type Crew, type CrewAutonomy, type CrewCustomPipelines, type CrewPatch } from "../../../shared/crew.ts";
import { ProjectBrowser } from "./ProjectBrowser";
import { ProjectGit, ProjectPulls } from "./ProjectGit";
import { LimitRow, SettingRow, SettingsCard } from "./SettingRow";

const STARTS = [
  { value: "propose", label: "After your OK", testId: "project-autonomy-propose" },
  { value: "run", label: "By themselves", testId: "project-autonomy-run" },
];

const CUSTOM = [
  { value: "off", label: "Off", testId: "project-custom-off" },
  { value: "ask", label: "Ask me", testId: "project-custom-ask" },
  { value: "allowed", label: "Allowed", testId: "project-custom-allowed" },
];

const CUSTOM_SAYS: Record<CrewCustomPipelines, string> = {
  allowed: "When no pipeline fits, it can put steps together for one task from the Agents of this project.",
  ask: "It can put steps together for one task from the Agents of this project. Such a task waits until you press Run on its card.",
  off: "Every task runs on one Agent or on a pipeline of this project.",
};

interface Props {
  crew: Crew;
  onChange: (patch: CrewPatch) => void;
  onDuplicate: (crew: Crew) => void;
  onGone: () => void;
}

interface Section {
  id: string;
  title: string;
  icon: LucideIcon;
  what: string;
  body: React.ReactNode;
}

/** The Settings tab of a project: groups of rows, and a menu of the groups beside them where there is room for one. */
export function ProjectSettings({ crew, onChange, onDuplicate, onGone }: Props) {
  const scroller = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(0);
  /** Where a press in the menu scrolled to. The last groups can't reach the top, so what was pressed stays marked until the next scroll. */
  const pressedAt = useRef<number | null>(null);
  const sections: Section[] = [
    ...(crew.leadOff ? [] : [{
      id: "orchestrator",
      title: "Orchestrator",
      icon: Bot,
      what: "How far it goes without you.",
      body: (
        <SettingsCard>
          <SettingRow
            label="New tasks start"
            labelId="project-autonomy"
            what={crew.autonomy === "run"
              ? "After it read text from outside, such as an issue somebody wrote, they wait until you trust that text."
              : "Each one waits in Backlog until you press Run on its card."}
          >
            <SegmentedControl size="sm" columns={2} className="w-60" aria-labelledby="project-autonomy" value={crew.autonomy} items={STARTS} onChange={(v) => onChange({ autonomy: v as CrewAutonomy })} />
          </SettingRow>
          <SettingRow label="Custom pipelines" labelId="project-custom" what={CUSTOM_SAYS[crew.customPipelines]}>
            <SegmentedControl size="sm" columns={3} className="w-60" aria-labelledby="project-custom" value={crew.customPipelines} items={CUSTOM} onChange={(v) => onChange({ customPipelines: v as CrewCustomPipelines })} />
          </SettingRow>
        </SettingsCard>
      ),
    }]),
    {
      id: "limits",
      title: "Limits",
      icon: Gauge,
      what: "Leave a field empty for no limit.",
      body: (
        <SettingsCard>
          <LimitRow
            id="project-limit"
            label="Tasks at once"
            what="Over the limit, tasks wait in line and start by themselves."
            max={CREW_LIMITS.maxParallel}
            value={crew.maxParallel}
            onSave={(maxParallel) => onChange({ maxParallel })}
          />
          {!crew.leadOff && crew.autonomy === "run" && (
            <>
              <LimitRow
                id="project-max-starts"
                label="Starts without a message from you"
                what="After this many tasks, the next ones wait until you write to the orchestrator."
                max={CREW_LIMITS.maxStarts}
                value={crew.maxStarts}
                onSave={(maxStarts) => onChange({ maxStarts })}
              />
              <LimitRow
                id="project-max-retries"
                label="Tries of one task without a message from you"
                what="How often the orchestrator may try a failed task again. After that it asks you."
                max={CREW_LIMITS.maxStarts}
                value={crew.maxRetries}
                onSave={(maxRetries) => onChange({ maxRetries })}
              />
              <LimitRow
                id="project-max-agents"
                label="Agents in one task"
                what="Steps and helpers together. A task with more steps waits for your OK, and past it a step gets no helpers."
                max={CREW_LIMITS.maxStarts}
                value={crew.maxAgents}
                onSave={(maxAgents) => onChange({ maxAgents })}
              />
              <LimitRow
                id="project-quota-reserve"
                label="Quota to keep free"
                unit="%"
                what="With less than this left, nothing is started on an account. Only for those with a usage meter."
                max={99}
                value={crew.quotaReserve}
                onSave={(quotaReserve) => onChange({ quotaReserve })}
              />
            </>
          )}
        </SettingsCard>
      ),
    },
    {
      id: "git",
      title: "Git",
      icon: GitBranch,
      what: `What ${crew.leadOff ? "the tasks" : "the orchestrator and the tasks"} of this project may do on GitHub, GitLab and Bitbucket, under your account.`,
      body: <ProjectGit crew={crew} onChange={onChange} />,
    },
    {
      id: "pulls",
      title: "Pull requests",
      icon: GitPullRequest,
      what: "What happens after a task opened one.",
      body: <ProjectPulls crew={crew} onChange={onChange} />,
    },
    { id: "browser", title: "Browser", icon: Globe, what: "Whose accounts its tabs use.", body: <ProjectBrowser crew={crew} onChange={onChange} /> },
    { id: "project", title: "Project", icon: FolderCog, what: "Share it, copy it, put it away or delete it.", body: <ProjectActions crew={crew} onChange={onChange} onDuplicate={onDuplicate} onGone={onGone} /> },
  ];

  const groups = () => [...scroller.current!.querySelectorAll<HTMLElement>("[data-settings-section]")];
  const jump = (i: number) => {
    const group = groups()[i];
    if (!group) return;
    group.scrollIntoView();
    group.focus({ preventScroll: true });
    pressedAt.current = scroller.current!.scrollTop;
    setActive(i);
  };
  const onScroll = () => {
    const { scrollTop, scrollHeight, clientHeight } = scroller.current!;
    if (pressedAt.current !== null && Math.abs(scrollTop - pressedAt.current) < 1) return;
    pressedAt.current = null;
    // The line that is read moves from the top to the bottom edge with the scroll, so every group gets its turn.
    const line = scrollTop + (scrollTop / Math.max(1, scrollHeight - clientHeight)) * clientHeight;
    setActive(Math.max(0, groups().findLastIndex((g) => g.offsetTop <= line)));
  };

  return (
    <div className="flex min-h-0 flex-1 [container-type:inline-size]">
      <nav aria-label="Settings of this project" className="hidden w-40 shrink-0 flex-col gap-0.5 py-5 pl-2 [@container_(min-width:52rem)]:flex">
        {sections.map(({ id, title, icon: Icon }, i) => (
          <Button
            key={id}
            size="sm"
            variant="ghost"
            aria-current={i === active ? "true" : undefined}
            className={cn("justify-start gap-2 font-normal", i === active ? "bg-accent text-accent-foreground" : "text-muted-foreground")}
            onClick={() => jump(i)}
          >
            <Icon className="size-3.5" aria-hidden /> {title}
          </Button>
        ))}
      </nav>
      <div ref={scroller} onScroll={onScroll} className="relative min-w-0 flex-1 overflow-y-auto px-5 py-5" data-testid="project-settings">
        <div className="mx-auto max-w-3xl space-y-7">
          {sections.map(({ id, title, what, body }) => (
            <section key={id} data-settings-section={id} tabIndex={-1} aria-labelledby={`project-settings-${id}`} className="scroll-mt-5 space-y-3 focus:outline-none">
              <div>
                <h2 id={`project-settings-${id}`} className="text-sm font-semibold">{title}</h2>
                <p className="text-xs text-muted-foreground">{what}</p>
              </div>
              {body}
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}

function ProjectActions({ crew, onChange, onDuplicate, onGone }: Props) {
  const confirm = useConfirm();
  const [failed, setFailed] = useState<string | null>(null);
  const [exporting, setExporting] = useState<BundleSelection | null>(null);
  const remove = async () => {
    const ok = await confirm({
      title: `Delete "${crew.name}"?`,
      description: `Its tasks stay, under ${EARLIER_TASKS_NAME}. Folders, pipelines and Agents are not touched.`,
      confirmLabel: "Delete project",
      variant: "destructive",
    });
    if (!ok) return;
    try {
      await deleteCrew(crew.id);
      onGone();
    } catch (e) {
      setFailed(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <>
      <SettingsCard>
        {crew.id !== EARLIER_TASKS_ID && (
          <SettingRow label="Export project" what="Its instructions, skills, pipelines and Agents as one file, to use elsewhere or share.">
            <Button size="sm" variant="outline" onClick={() => setExporting({ agentIds: [], pipelineIds: [], projectIds: [crew.id], all: false })} data-testid="export-project">Export…</Button>
          </SettingRow>
        )}
        {crew.id !== EARLIER_TASKS_ID && (
          <SettingRow label="Duplicate project" what="Opens a new project with the same setup and settings, to change before you create it.">
            <Button size="sm" variant="outline" onClick={() => onDuplicate(crew)} data-testid="duplicate-project">Duplicate…</Button>
          </SettingRow>
        )}
        {crew.archivedAt === null ? (
          <SettingRow label="Archive project" what="Moves it to Archived, with its tasks. No new task can start in it.">
            <Button size="sm" variant="outline" onClick={() => onChange({ archived: true })}>Archive</Button>
          </SettingRow>
        ) : (
          <SettingRow label="Restore project" what="Moves it back to your projects.">
            <Button size="sm" variant="outline" onClick={() => onChange({ archived: false })}>Restore</Button>
          </SettingRow>
        )}
        {crew.id !== EARLIER_TASKS_ID && (
          <SettingRow label="Delete project" what={`Its tasks stay, under ${EARLIER_TASKS_NAME}.`}>
            <Button size="sm" variant="outline" className="text-danger hover:text-danger" onClick={() => void remove()}>Delete</Button>
          </SettingRow>
        )}
      </SettingsCard>
      {failed && <Notice tone="danger">{failed}</Notice>}
      <ExportBundleDialog open={exporting !== null} selection={exporting} onClose={() => setExporting(null)} />
    </>
  );
}
