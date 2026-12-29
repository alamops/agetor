import { useCallback, useEffect, useId, useState } from "react";
import { Notice } from "@/components/ui/notice";
import { ResizeHandle } from "@/components/ui/resize-handle";
import { TabPanel, Tabs } from "@/components/ui/tabs";
import { BrowserButton } from "@/components/browser/BrowserButton";
import { BrowserPanel } from "@/components/browser/BrowserPanel";
import { setBrowserOpen, useBrowserOpen, useBrowserPlace } from "@/lib/browser";
import { useCrewEditor } from "@/lib/crews";
import { CHAT_BESIDE_BROWSER, readChatWidth, writeChatWidth } from "@/lib/panel-width";
import { cn } from "@/lib/utils";
import type { BrowserOwner } from "../../../shared/browser.ts";
import { EARLIER_TASKS_ID, type Crew } from "../../../shared/crew.ts";
import type { AgentStatus, Harness } from "../../../shared/types.ts";
import { ProjectConversation, type ProjectConversationProps } from "./ProjectConversation";
import { TaskHolds } from "./LeadHolds";
import { ProjectFields } from "./ProjectFields";
import { ProjectNotes } from "./ProjectNotes";
import { ProjectSettings } from "./ProjectSettings";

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
  const asks = (lead?.pendingInteractionCount ?? 0) > 0
    || (!leadOff && chat.tasks.some((t) => t.crewId === crew.id && t.archivedAt == null && t.pendingInteractionCount > 0));
  const { value, change, saving, error } = useCrewEditor(crew);
  const [browserOwner] = useState<BrowserOwner>({ kind: "crew", id: crew.id });
  const browserOpen = useBrowserOpen(browserOwner);
  useBrowserPlace(browserOwner, crew.id);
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
      {error && tab !== "setup" && <Notice tone="danger" className="mx-5 mt-3" data-testid="project-save-error">Not saved: {error}</Notice>}
      {tab === "chat" ? (
        <TabPanel tabsId={tabsId} value={tab} tabIndex={-1} className="flex min-h-0 flex-1 flex-col">
          {leadOff ? <><TaskHolds crew={crew} />{board}</> : <ProjectConversation {...chat} crew={crew} harnesses={harnesses} agents={agentStatuses} homeDir={homeDir} onOpenSetup={openSetup} />}
        </TabPanel>
      ) : tab === "settings" ? (
        <TabPanel tabsId={tabsId} value={tab} tabIndex={-1} className="flex min-h-0 flex-1 flex-col">
          <ProjectSettings crew={value} onChange={change} onDuplicate={onDuplicate} onGone={onGone} />
        </TabPanel>
      ) : (
        <TabPanel tabsId={tabsId} value={tab} className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <div className="mx-auto max-w-2xl space-y-4">
            {error && <Notice tone="danger" data-testid="project-save-error">Not saved: {error}</Notice>}
            <ProjectFields idPrefix="project" fixedName={crew.id === EARLIER_TASKS_ID} value={value} onChange={change} harnesses={harnesses} agentStatuses={agentStatuses} homeDir={homeDir} />
            <ProjectNotes crew={crew} />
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
