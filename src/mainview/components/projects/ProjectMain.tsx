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
import { ProjectTerminal, ProjectTerminalButton, useProjectTerminal } from "./ProjectTerminal";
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
  chat: Omit<ProjectConversationProps, "crew" | "barSlot" | "onOpenSetup" | "agents" | "harnesses" | "homeDir">;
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
  const chatShown = tab === "chat" && !leadOff;
  const shownLead = chatShown ? lead?.id ?? null : null;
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
  const terminal = useProjectTerminal(crew);
  const [barSlot, setBarSlot] = useState<HTMLElement | null>(null);
  const [chatWidth, setChatWidth] = useState(readChatWidth);
  const main = (
    <section
      aria-label={crew.name}
      style={browserOpen ? { flexBasis: chatWidth } : undefined}
      className={cn("relative flex min-h-0 flex-col", browserOpen ? "min-w-80 shrink grow-0 border-r border-border/60" : "min-w-0 flex-1")}
    >
      {/* One line, as high as the headers of the panels beside it. On less room the chat's controls and the name give way
          (`ProjectChatBar`), and under 42rem, as beside the browser, the controls get a line of their own. */}
      <header className="group/header shrink-0 border-b border-border/60 [container-type:inline-size]" data-testid="project-header">
        <div className={cn("flex min-h-[calc(2.75rem-1px)] items-center gap-x-3 gap-y-1.5 px-5 py-1.5", chatShown && "flex-wrap [@container_(min-width:42rem)]:flex-nowrap")}>
          <h1
            className={cn("min-w-0 truncate text-base font-semibold", chatShown && "max-w-[calc(100%-19rem)] [@container_(min-width:42rem)]:max-w-[15%] [@container_(min-width:42rem)]:shrink-0 [@container_(min-width:66rem)]:max-w-none [@container_(min-width:66rem)]:shrink-[99] [@container_(min-width:42rem)_and_(max-width:47.99rem)]:sr-only [@container_(min-width:42rem)_and_(max-width:52.99rem)]:group-has-[[data-in-stack]]/header:sr-only [@container_(min-width:66rem)]:min-w-16")}
            title={crew.name}
          >
            {crew.name}
            {crew.archivedAt !== null && <span className="ml-2 text-xs font-normal text-muted-foreground">Archived</span>}
          </h1>
          <Tabs<Tab>
            id={tabsId}
            value={tab}
            onChange={setTab}
            aria-label="Project"
            className="shrink-0 flex-nowrap gap-0.5 [&>button]:h-7 [&>button]:px-2 [@container_(min-width:66rem)]:[&>button]:px-3"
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
          {chatShown && <div ref={setBarSlot} className="order-last flex min-w-0 basis-full [@container_(min-width:42rem)]:order-none [@container_(min-width:42rem)]:flex-auto" />}
          <span className={cn("flex shrink-0 items-center gap-2", chatShown ? "ml-auto [@container_(min-width:42rem)]:-ml-1.5" : "ml-auto")}>
            <span role="status" className={cn("text-xs text-muted-foreground empty:-mr-2", chatShown && "[@container_(max-width:41.99rem)]:sr-only")}>{saving ? "Saving…" : ""}</span>
            <span className="flex items-center gap-0.5">
              <ProjectTerminalButton terminal={terminal} className="size-7" />
              <BrowserButton owner={browserOwner} className="size-7" />
            </span>
          </span>
        </div>
      </header>
      {error && tab !== "setup" && <Notice tone="danger" className="mx-5 mt-3" data-testid="project-save-error">Not saved: {error}</Notice>}
      {tab === "chat" ? (
        <TabPanel tabsId={tabsId} value={tab} tabIndex={-1} className={cn("flex min-h-0 flex-1 flex-col", leadOff && "[contain:size]")}>
          {leadOff ? <><TaskHolds crew={crew} />{board}</> : <ProjectConversation {...chat} crew={crew} barSlot={barSlot} harnesses={harnesses} agents={agentStatuses} homeDir={homeDir} onOpenSetup={openSetup} />}
        </TabPanel>
      ) : tab === "settings" ? (
        <TabPanel tabsId={tabsId} value={tab} tabIndex={-1} className="flex min-h-0 flex-1 flex-col [contain:size]">
          <ProjectSettings crew={value} onChange={change} onDuplicate={onDuplicate} onGone={onGone} />
        </TabPanel>
      ) : (
        <TabPanel tabsId={tabsId} value={tab} className="min-h-0 flex-1 overflow-y-auto px-5 py-4 [contain:size]">
          <div className="mx-auto max-w-2xl space-y-4">
            {error && <Notice tone="danger" data-testid="project-save-error">Not saved: {error}</Notice>}
            <ProjectFields idPrefix="project" fixedName={crew.id === EARLIER_TASKS_ID} value={value} onChange={change} saveError={error} harnesses={harnesses} agentStatuses={agentStatuses} homeDir={homeDir} />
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
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {/* What can scroll here has `contain: size`, so with the terminal open this is never lower than the header and the
          chat's box, with what waits for the person (`--holds`): the terminal gives way to them. */}
      <div className={cn("flex min-w-0", terminal.open ? "flex-[1_0_auto] [--holds:clamp(4rem,100vh-27rem,30vh)]" : "min-h-0 flex-1")}>
        {main}
        {browserOpen && (
          <div className="flex min-w-80 flex-1 [contain:size]">
            <BrowserPanel owner={browserOwner} crewId={browserOwner.id} active={chat.active} onClose={() => setBrowserOpen(browserOwner, false)} />
          </div>
        )}
      </div>
      {terminal.open && <ProjectTerminal crew={crew} terminal={terminal} />}
    </div>
  );
}
