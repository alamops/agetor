import { useCallback, useEffect, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm";
import { Field, FieldDescription, FieldLabel, fieldDescriptionId } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Notice } from "@/components/ui/notice";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { ResizeHandle } from "@/components/ui/resize-handle";
import { TabPanel, Tabs } from "@/components/ui/tabs";
import { BrowserButton } from "@/components/browser/BrowserButton";
import { ExportBundleDialog } from "@/components/bundle";
import { BrowserPanel } from "@/components/browser/BrowserPanel";
import { setBrowserOpen, useBrowserOpen, useBrowserPlace } from "@/lib/browser";
import { deleteCrew, useCrewEditor } from "@/lib/crews";
import { isImeKey } from "@/lib/ime-key";
import { CHAT_BESIDE_BROWSER, readChatWidth, writeChatWidth } from "@/lib/panel-width";
import { cn } from "@/lib/utils";
import type { BrowserOwner } from "../../../shared/browser.ts";
import type { BundleSelection } from "../../../shared/bundle.ts";
import { CREW_LIMITS, EARLIER_TASKS_ID, EARLIER_TASKS_NAME, type Crew, type CrewAutonomy, type CrewCustomPipelines, type CrewPatch } from "../../../shared/crew.ts";
import type { AgentStatus, Harness } from "../../../shared/types.ts";
import { ProjectConversation, type ProjectConversationProps } from "./ProjectConversation";
import { TaskHolds } from "./LeadHolds";
import { ProjectFields } from "./ProjectFields";
import { ProjectBrowser } from "./ProjectBrowser";
import { ProjectGit } from "./ProjectGit";
import { ProjectNotes } from "./ProjectNotes";

type Tab = "chat" | "setup" | "settings";

interface Props {
  crew: Crew;
  harnesses: Harness[];
  agentStatuses: AgentStatus[];
  homeDir: string;
  /** The project's board, which stands in the place of its conversation while its orchestrator is off. */
  board: React.ReactNode;
  /** What the conversation needs from the app. */
  chat: Omit<ProjectConversationProps, "crew" | "onOpenSetup" | "agents" | "harnesses" | "homeDir">;
  /** Raised to bring the conversation up, from a notification for one. */
  chatRequest: number;
  /** The orchestrator whose chat is on the screen, null when none is. */
  onChatShown: (leadId: string | null) => void;
  /** Start a new project from this one. */
  onDuplicate: (crew: Crew) => void;
  /** It was deleted: there is nothing left to show here. */
  onGone: () => void;
}

/** The middle of the project screen. Mount it under `key={crew.id}`: the tab
 *  and the unsaved edits belong to one project. */
export function ProjectMain({ crew, harnesses, agentStatuses, homeDir, board, chat, chatRequest, onChatShown, onDuplicate, onGone }: Props) {
  const tabsId = useId();
  const [tab, setTab] = useState<Tab>("chat");
  useEffect(() => setTab("chat"), [chatRequest]);
  const openSetup = useCallback(() => setTab("setup"), []);
  const { lead } = chat;
  const { leadOff } = crew;
  const shownLead = tab === "chat" && !leadOff ? lead?.id ?? null : null;
  useEffect(() => {
    onChatShown(shownLead);
    return () => onChatShown(null);
  }, [shownLead, onChatShown]);
  const asks = (lead?.pendingInteractionCount ?? 0) > 0;
  const { value, change, saving, error } = useCrewEditor(crew);
  const [browserOwner] = useState<BrowserOwner>({ kind: "crew", id: crew.id });
  const browserOpen = useBrowserOpen(browserOwner);
  useBrowserPlace(browserOwner);
  const [chatWidth, setChatWidth] = useState(readChatWidth);
  const main = (
    <section
      aria-label={crew.name}
      style={browserOpen ? { flexBasis: chatWidth } : undefined}
      className={cn("relative flex min-h-0 flex-col", browserOpen ? "min-w-80 shrink grow-0 border-r border-border/60" : "min-w-0 flex-1")}
    >
      <header className="shrink-0 border-b border-border/60 px-5 pt-4">
        <div className="flex items-baseline justify-between gap-3">
          <h1 className="min-w-0 truncate text-base font-semibold" title={crew.name}>
            {crew.name}
            {crew.archivedAt !== null && <span className="ml-2 text-xs font-normal text-muted-foreground">Archived</span>}
          </h1>
          <span className="flex shrink-0 items-center gap-2">
            <span role="status" className="text-xs text-muted-foreground">{saving ? "Saving…" : ""}</span>
            <BrowserButton owner={browserOwner} className="size-7" />
          </span>
        </div>
        <Tabs<Tab>
          id={tabsId}
          value={tab}
          onChange={setTab}
          aria-label="Project"
          className="-ml-2 py-2"
          items={[
            {
              value: "chat",
              label: leadOff ? "Board" : "Conversation",
              badge: tab !== "chat" && (asks || lead?.unread) ? (
                <span role="img" aria-label={asks ? "Waits for you" : "New reply"} className={cn("inline-block size-2 rounded-full", asks ? "bg-warning" : "bg-info")} />
              ) : undefined,
            },
            { value: "setup", label: "Setup" },
            { value: "settings", label: "Settings" },
          ]}
        />
      </header>
      {error && tab === "chat" && <Notice tone="danger" className="mx-5 mt-3" data-testid="project-save-error">Not saved: {error}</Notice>}
      {tab === "chat" ? (
        <TabPanel tabsId={tabsId} value={tab} tabIndex={-1} className="flex min-h-0 flex-1 flex-col">
          {leadOff ? <><TaskHolds crew={crew} />{board}</> : <ProjectConversation {...chat} crew={crew} harnesses={harnesses} agents={agentStatuses} homeDir={homeDir} onOpenSetup={openSetup} />}
        </TabPanel>
      ) : (
      <TabPanel tabsId={tabsId} value={tab} className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        <div className="mx-auto max-w-2xl space-y-4">
          {error && <Notice tone="danger" data-testid="project-save-error">Not saved: {error}</Notice>}
          {tab === "setup" && (
            <>
              <ProjectFields idPrefix="project" fixedName={crew.id === EARLIER_TASKS_ID} value={value} onChange={change} harnesses={harnesses} agentStatuses={agentStatuses} homeDir={homeDir} />
              <ProjectNotes crew={crew} />
            </>
          )}
          {tab === "settings" && <ProjectSettings crew={value} onChange={change} onDuplicate={onDuplicate} onGone={onGone} />}
        </div>
      </TabPanel>
      )}
      {browserOpen && (
        <ResizeHandle
          label="Resize the conversation"
          testId="project-browser-resize"
          value={chatWidth}
          min={CHAT_BESIDE_BROWSER.min}
          max={CHAT_BESIDE_BROWSER.max}
          onChange={setChatWidth}
          onCommit={writeChatWidth}
          onReset={() => {
            setChatWidth(CHAT_BESIDE_BROWSER.fallback);
            writeChatWidth(CHAT_BESIDE_BROWSER.fallback);
          }}
        />
      )}
    </section>
  );
  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      {main}
      {browserOpen && (
        <div className="flex min-w-80 flex-1">
          <BrowserPanel owner={browserOwner} crewId={browserOwner.id} active={chat.active} onClose={() => setBrowserOpen(browserOwner, false)} />
        </div>
      )}
    </div>
  );
}

interface LimitProps {
  id: string;
  label: string;
  /** What it does, and what an empty field means. */
  says: string;
  unit?: string;
  max: number;
  value: number | null;
  onSave: (limit: number | null) => void;
}

/** A number, or nothing for no limit. Saved when the field is left. */
function LimitField({ id, label, says, unit, max, value, onSave }: LimitProps) {
  /** What is being typed; null shows what is saved, whoever saved it. */
  const [typed, setTyped] = useState<string | null>(null);
  const draft = typed ?? (value === null ? "" : String(value));
  const parsed = draft.trim() === "" ? null : Number(draft);
  const valid = parsed === null || (Number.isInteger(parsed) && parsed >= 1 && parsed <= max);
  return (
    <Field controlId={id}>
      <FieldLabel>{label}</FieldLabel>
      <div className="flex items-center gap-2">
        <Input
          id={id}
          data-testid={id}
          inputMode="numeric"
          className="w-40"
          value={draft}
          placeholder="No limit"
          aria-invalid={!valid}
          aria-describedby={fieldDescriptionId(id)}
          onChange={(e) => setTyped(e.target.value)}
          onBlur={() => {
            if (!valid) return;
            if (parsed !== value) onSave(parsed);
            setTyped(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !isImeKey(e)) e.currentTarget.blur();
          }}
        />
        {unit && <span className="text-xs text-muted-foreground">{unit}</span>}
      </div>
      <FieldDescription className={valid ? undefined : "text-danger"}>{valid ? says : `A whole number from 1 to ${max}, or empty for no limit.`}</FieldDescription>
    </Field>
  );
}

const STARTS = [
  { value: "run", label: "By themselves", testId: "project-autonomy-run" },
  { value: "propose", label: "After your OK", testId: "project-autonomy-propose" },
];

const CUSTOM = [
  { value: "allowed", label: "Allowed", testId: "project-custom-allowed" },
  { value: "ask", label: "Ask me", testId: "project-custom-ask" },
  { value: "off", label: "Off", testId: "project-custom-off" },
];

const CUSTOM_SAYS: Record<CrewCustomPipelines, string> = {
  allowed: "When no pipeline fits, the orchestrator can put steps together for one task from the Agents of this project.",
  ask: "The orchestrator can put steps together for one task from the Agents of this project. Such a task waits until you press Run on its card.",
  off: "Every task runs on one Agent or on a pipeline of this project.",
};

function ProjectSettings({ crew, onChange, onDuplicate, onGone }: { crew: Crew; onChange: (patch: CrewPatch) => void; onDuplicate: (crew: Crew) => void; onGone: () => void }) {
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
    <div className="space-y-6">
      {!crew.leadOff && (
        <div className="space-y-1.5">
          <span id="project-autonomy" className="block text-xs font-medium text-muted-foreground">Tasks the orchestrator makes start</span>
          <SegmentedControl size="sm" aria-labelledby="project-autonomy" value={crew.autonomy} items={STARTS} onChange={(v) => onChange({ autonomy: v as CrewAutonomy })} />
          <p className="text-xs text-muted-foreground">
            {crew.autonomy === "run"
              ? "After it read text from outside, such as an issue somebody wrote, they wait until you trust that text."
              : "Each one waits in Backlog until you press Run on its card."}
          </p>
        </div>
      )}
      {!crew.leadOff && (
        <div className="space-y-1.5">
          <span id="project-custom" className="block text-xs font-medium text-muted-foreground">Custom pipelines</span>
          <SegmentedControl size="sm" aria-labelledby="project-custom" value={crew.customPipelines} items={CUSTOM} onChange={(v) => onChange({ customPipelines: v as CrewCustomPipelines })} />
          <p className="text-xs text-muted-foreground">{CUSTOM_SAYS[crew.customPipelines]}</p>
        </div>
      )}
      <LimitField
        id="project-limit"
        label="Tasks at once"
        says="Over a limit, tasks wait in line and start by themselves."
        max={CREW_LIMITS.maxParallel}
        value={crew.maxParallel}
        onSave={(maxParallel) => onChange({ maxParallel })}
      />
      {!crew.leadOff && crew.autonomy === "run" && (
        <>
          <LimitField
            id="project-max-starts"
            label="Starts without a message from you"
            says="How many tasks the orchestrator may start before you write to it again. The ones after that wait for you."
            max={CREW_LIMITS.maxStarts}
            value={crew.maxStarts}
            onSave={(maxStarts) => onChange({ maxStarts })}
          />
          <LimitField
            id="project-max-retries"
            label="Tries of one task without a message from you"
            says="How often the orchestrator may try a task that failed again before you write to it. After that it asks you."
            max={CREW_LIMITS.maxStarts}
            value={crew.maxRetries}
            onSave={(maxRetries) => onChange({ maxRetries })}
          />
          <LimitField
            id="project-max-agents"
            label="Agents in one task"
            says="Steps and helpers together. A task with more steps waits for your OK, and past it a step gets no helpers."
            max={CREW_LIMITS.maxStarts}
            value={crew.maxAgents}
            onSave={(maxAgents) => onChange({ maxAgents })}
          />
          <LimitField
            id="project-quota-reserve"
            label="Quota to keep free"
            unit="%"
            says="With less than this left of an account's quota, the orchestrator starts nothing on it. Only for accounts with a usage meter."
            max={99}
            value={crew.quotaReserve}
            onSave={(quotaReserve) => onChange({ quotaReserve })}
          />
        </>
      )}
      <ProjectBrowser crew={crew} onChange={onChange} />
      <ProjectGit crew={crew} onChange={onChange} />
      {crew.follow === "act" && crew.git.read !== "off" && (
        <LimitField
          id="project-max-rounds"
          label="Rounds with a bot"
          says="How often in a row a task may work on what only bots wrote on its pull request, such as a review bot. After that it asks you."
          max={CREW_LIMITS.maxStarts}
          value={crew.maxRounds}
          onSave={(maxRounds) => onChange({ maxRounds })}
        />
      )}
      {failed && <Notice tone="danger">{failed}</Notice>}
      <ExportBundleDialog open={exporting !== null} selection={exporting} onClose={() => setExporting(null)} />
      <div className="space-y-3 border-t border-border/60 pt-4">
        {crew.id !== EARLIER_TASKS_ID && (
          <Action title="Export project" detail="Its instructions, skills, pipelines and Agents as one file, for another computer or another person.">
            <Button size="sm" variant="outline" onClick={() => setExporting({ agentIds: [], pipelineIds: [], projectIds: [crew.id], all: false })} data-testid="export-project">Export…</Button>
          </Action>
        )}
        {crew.id !== EARLIER_TASKS_ID && (
          <Action title="Duplicate project" detail="Opens a new project with the same setup and settings, to change before you create it.">
            <Button size="sm" variant="outline" onClick={() => onDuplicate(crew)} data-testid="duplicate-project">Duplicate…</Button>
          </Action>
        )}
        {crew.archivedAt === null ? (
          <Action title="Archive project" detail="Moves it to Archived, with its tasks. No new task can start in it.">
            <Button size="sm" variant="outline" onClick={() => onChange({ archived: true })}>Archive</Button>
          </Action>
        ) : (
          <Action title="Restore project" detail="Moves it back to your projects.">
            <Button size="sm" variant="outline" onClick={() => onChange({ archived: false })}>Restore</Button>
          </Action>
        )}
        {crew.id !== EARLIER_TASKS_ID && (
          <Action title="Delete project" detail={`Its tasks stay, under ${EARLIER_TASKS_NAME}.`}>
            <Button size="sm" variant="outline" className="text-danger hover:text-danger" onClick={() => void remove()}>Delete</Button>
          </Action>
        )}
      </div>
    </div>
  );
}

function Action({ title, detail, children }: { title: string; detail: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <div className="min-w-0">
        <p className="text-sm font-medium">{title}</p>
        <p className="text-xs text-muted-foreground">{detail}</p>
      </div>
      {children}
    </div>
  );
}
