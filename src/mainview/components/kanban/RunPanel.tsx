import { isImeKey } from "@/lib/ime-key";
import { Fragment, memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type ComponentProps, type ComponentType } from "react";
import { createPortal } from "react-dom";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { toast } from "sonner";
import {
  AlertTriangle, Archive, ArchiveRestore, ArrowDown, ArrowRightLeft, ArrowUp, Blocks, BookmarkPlus, Bot, Check, ChevronDown, ChevronRight, ChevronUp, CircleDot, ClipboardList, CornerDownRight, Eye, FolderOpen, FileText, FilePenLine, FilePlus, Folder,  GitCommit, GitCompare, GitMerge, GitPullRequest, Globe, HelpCircle, Info, ListTodo, Loader2, Paperclip, Plug, Radar, RefreshCw, Search, Send, ShieldAlert, Slash, SquareSlash,
  Play, Pencil, Sparkles, Square, Terminal, Trash2, Workflow, Wrench, X,
} from "lucide-react";
import { BOARD_DRAG_SELECTOR } from "@/lib/board-keyboard";
import { api, ApiError, commitPushPrompt, type AgentModelMap, type PendingInteraction } from "@/lib/api";
import { resolveTaskProfileDisplay, type TaskProfileDisplay } from "@/lib/agent-profiles";
import { shouldShowSubagentTabs, resolveActiveStream, splitTabsForOverflow, sortSubagentTabs, anySubagentRunning } from "@/lib/subagent-tabs";
import { prHeadBranch, repositoryPrHead, shouldOfferCommitPushForTask, shouldOfferOpenPr, type TaskGitStatus } from "@/lib/commit-push";
import { driftOf, driftTitle } from "@/lib/branch-drift";
import { IDENTIFIER_INPUT_PROPS } from "@/lib/identifier-input";
import { findMatchingEventIds, resolveActiveMatchIndex, stepMatchIndex } from "@/lib/event-search";
import { bootstrapPendingInteractions, mergePendingInteraction, mergePendingInteractionSnapshot } from "@/lib/merge-pending-interaction";
import { EXPAND_EVENT } from "@/lib/expand-on-jump";
import { publishHandoffSearchSession } from "@/lib/handoff-search-hint";
import { contentSignature, reuseIfSameContent, type Signed } from "@/lib/pipeline-run-signature";
import { useExpandOnJump } from "@/lib/use-expand-on-jump";
import { collectRunProposals, type RunProposal } from "@/lib/pr-proposal";
import { buildPrPlan, headHasPr, planReposForTask, proposalHeadsNeedingPr } from "@/lib/pr-plan";
import {
  cachedProviderIdentity,
  loadProviderIdentity,
  providerInfoVersion,
  subscribeProviderInfo,
} from "@/lib/provider-info-cache";
import { headerPr, livePr, taskPrsOf } from "../../../shared/task-prs.ts";
import { ContextMenu } from "@/components/ui/context-menu";
import { CreatePrsDialog } from "./CreatePrsDialog";
import { EditTaskDialog } from "./EditTaskDialog";
import { canEditTaskDetails } from "@/lib/task-card-actions";
import {
  isPrBatchRunning,
  openFolderUnavailableReason,
  resolveConflictsKey,
  selectedRepositoryName,
  subscribePrBatches,
} from "@/lib/multi-repo-ui";
import {
  removalMergeFields,
  removeRepositoryBlockReason,
  removeRepositoryConfirmCopy,
  repositoryDetails,
  repositoryProblem,
} from "@/lib/repo-removal";
import { isMultiRepoTask } from "../../../shared/multi-repo.ts";
import { antigravityClassOf, antigravityStartMode } from "@/lib/antigravity-ui";
import { useConfirm } from "@/components/ui/confirm";
import { hasDialogKeyboard } from "@/components/ui/dialog";
import { issueProjectPath } from "@/lib/repo-selection";
import { parsePrUrl, parsePullNumber, canOfferResolveConflicts } from "@/lib/pr-url";
import { buildResolveConflictsPrompt } from "@/lib/resolve-conflicts-prompt";
import { EVENTS_TRIM_SLACK, eventWindowKeepCount } from "@/lib/event-window";
import { createCardHold, watchCardHold } from "@/lib/card-hold";
import { followsBottom, nextFollowTop, sameItems } from "@/lib/follow-bottom";
import { openLink } from "@/lib/open-link";
import { useOfferMessageTarget } from "@/lib/message-target";
import { useTaskTests } from "@/lib/task-tests";
import { isFailed } from "../../../shared/web-tests.ts";
import { TaskTestsPane } from "@/components/browser/TaskTests";
import { appendQuote, replyPictures, withReplies } from "@/lib/quote-selection";
import { multiScopesOrNull, useProjectFiles, useProjectFileScopes, type FileScope, type NamedFileScope } from "@/lib/use-project-files";
import { fileScopeForTask, multiRepoFileScopes } from "../../../shared/file-scope.ts";
import {
  emptyOpencodeDrafts,
  opencodeAnswerBody,
  opencodeOptionValue,
  OPENCODE_REASON_ALLOW_HINT,
  OPENCODE_REJECT_REASON_HELP,
  opencodePermissionBody,
  opencodePermissionOptionBlocked,
} from "@/lib/opencode-interactions";
import { cursorAskCardHeading, cursorAskFromToolUse, cursorAskOptionChoiceLabel, cursorAskOptionValue, cursorAskPicksFromValues, cursorAskToolFooter } from "../../../shared/cursor-ask.ts";
import { askCanBeSkipped, askDraftAnswered, askTextPlaceholder, toggleAskPick, type AskDraft } from "../../../shared/ask-draft.ts";
import { foldToolUseRevisions, supersededToolUseIndexes } from "../../../shared/tool-use-revisions.ts";
import { isMacPlatform } from "@/lib/platform";
import { FIND_SHORTCUT_BLOCKING_LAYERS, isFindShortcut, PROJECT_CHAT_SELECTOR } from "@/lib/find-shortcut";
import { AtFileAutocomplete } from "./AtFileAutocomplete";
import { AtHighlightBackdrop } from "./AtHighlightBackdrop";
import { shortenTaskPaths } from "@/lib/shorten-task-paths";
import { fxUsageChipText, fxUsageTitle, mergeFxUsage, parseFxUsage } from "@/lib/fx-usage";
import { useCountdown, useNowTicker } from "@/lib/fx-auto-resume";
import { renderLinkified } from "@/lib/linkify";
import { subscribePipelineGlobalEvents } from "@/lib/pipeline-events";
import { helperStripNames } from "@/lib/pipelines";
import {
  FX_RESUME_UNSUPPORTED_TEXT,
  fxRecoveryNoticeText,
  fxRecoverySummaryLine,
  fxSupportsContinueRecovery,
  isFxRecoveryResumable,
  parseFxRecoveryPayload,
} from "../../../shared/fx-recovery.ts";
import { reconcileById } from "@/lib/reconcile";
import { setBrowserOpen, useBrowserOpen, useBrowserPlace } from "@/lib/browser";
import { BrowserButton } from "@/components/browser/BrowserButton";
import { BrowserPanel } from "@/components/browser/BrowserPanel";
import { type BrowserOwner, browserOwnerKey } from "../../../shared/browser.ts";
import { RUN_PANEL_DEFAULT_WIDTH, RUN_PANEL_MIN_WIDTH, clampPanelWidth, readPanelWidth, writePanelWidth } from "@/lib/panel-width";
import { QuoteSelectionButton } from "./QuoteSelectionButton";
import { cardReply, interactionQuote, planQuote, turnDown } from "@/lib/card-chat";
import { ChatAboutButton } from "./ChatAboutButton";
import { ReplyCards } from "./ReplyCards";
import type { GitHubPullPrefill } from "./GitHubDialog";
import { Button, buttonVariants } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { Notice } from "@/components/ui/notice";
import { TaskChangesPane } from "./TaskChangesPane";
import {
  taskPanelTabs,
  TASK_PANEL_TAB_LABEL,
  formatElapsed,
  extensionAsk,
  interactionAsk,
  stepTaskPanelTab,
  taskPanelStatus,
  type TaskPanelStatus,
  type TaskPanelTab,
} from "@/lib/task-panel-view";
import { Badge, badgeVariants } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { abbreviateHome, cn } from "@/lib/utils";
import { tmuxChoiceLabel } from "@/lib/tmux-prompt";
import { SubagentStopButton } from "@/components/kanban/SubagentStopButton";
import { TrustCard } from "@/components/kanban/TrustCard";
import { RunNotes } from "@/components/kanban/RunNotes";
import { BackgroundCommands } from "@/components/kanban/BackgroundCommands";
import { QueuedMessages } from "@/components/kanban/QueuedMessages";
import { shouldPollBackgroundCommands } from "@/lib/background-commands";
import { runIsReconnecting } from "@/lib/run-notes";
import { getClaudeExtState, openClaudeExt, useClaudeExtOverview, useClaudeExtVersion } from "@/lib/claude-ext-store";
import { managerSigns } from "@/lib/claude-ext-view";
import { ClaudeExtNotice, ClaudeLinkActions } from "@/components/kanban/ClaudeExtNotice";
import { focusHomeRef } from "@/components/claude-ext/focus-home";
import { trustCardView } from "@/lib/trust-card";
import {
  formatHarnessSwapNotice,
  isHarnessStackContinuation,
  parseHarnessSwapNotice,
} from "../../../shared/harness-stack.ts";
import { harnessStackBannerView } from "@/lib/harness-stack-banner";
import { agentSwitchPatch } from "@/lib/agent-switch";
import { groupStickySections, stickySectionKeys, type StickyItem } from "@/lib/sticky-sections";
import { stackPickerOptions, stackPositionFor } from "@/lib/stack-badge";
import { switchAccountFailureToast, taskPatchFailureToast } from "@/lib/task-patch-failure";
import { iconForRef, refBasename } from "@/lib/file-icons";
import {
  AGENT_OPTIONS,
  DEFAULT_MODEL,
  defaultModeFor,
  EVENTS_WINDOW_MAX,
  FX_AUTO_RESUME_MAX,
  FX_PROVIDER_STATUS_PREFIX,
  FX_RECOVERY_STATUS_PREFIX,
  FX_SESSION_TITLE_STATUS_PREFIX,
  FX_USAGE_STATUS_PREFIX,
  HARNESS_SWAP_STATUS_PREFIX,
  isInternalStatusSentinel,
  cursorModelSupportsMaxMode,
  EFFORT_OPTIONS,
  orderEfforts,
  supportedModes,
  type AgentKind,
  type AgentProfile,
  type AgentStatus,
  type AvailableCommand,
  type Harness,
  type HarnessLimitState,
  type HarnessStack,
  type BacklogMessage,
  type FxRecoveryPayload,
  type AgentProfileSnapshot,
  type FxUsagePayload,
  type GitHubPullMergeability,
  type PipelineGraph,
  type PipelineRunState,
  type PipelineStepRecord,
  type Run,
  type RunEvent,
  type Subagent,
  type SubagentEvent,
  type Task,
  type TaskDraft,
  type TaskEventsReplayMeta,
  type TaskFxRecovery,
  type TaskPlan,
  type QuotedReply,
  type TaskReference,
  type TaskRepository,
  type ToolResultAttachment,
  type ToolResultRetention,
  retentionTrimNote,
} from "../../../shared/types.ts";
import { appendReferences } from "../../../shared/refs.ts";
import { parseSentFilesToolUse } from "../../../shared/sent-files.ts";
import { stepNameById } from "../../../shared/pipeline.ts";
import type { DiscoveredModel } from "../../../shared/model-options.ts";
import {
  buildModelOptions,
  effortOptionsFor,
  resolveDefaultEffort,
  resolveDefaultModel,
  retainableEffortsFor,
  speedNoticeFor,
  speedOptionsFor,
  speedTiersKnown,
} from "../../../shared/model-catalog.ts";
import { modelDisplayName } from "../../../shared/model-display.ts";
import { parseIssueUrl } from "../../../shared/issue-task.ts";
import { MANAGER_SLASH_COMMANDS, type ManagerSlashTarget, type ManagerTab } from "../../../shared/claude-ext.ts";
import { managerSlashTarget } from "../../../shared/claude-ext-parse.ts";
import { claudeLinkCardAddress } from "../../../shared/tmux-choice-class.ts";
import { draftsEqual, normalizeDraft } from "@/lib/draft";
import { registerSink, registerTaskSink, trackDraftWrite } from "@/lib/dictation/controller";
import { useDictationSelector } from "@/lib/dictation/store";
import { trackSubmit, useSubmitScope } from "@/lib/dictation/submit-scope";
import { createEventDeduper } from "@/lib/event-dedup";
import { collapseRepeatedStatusChips, dropTurnBookkeeping, withRebuilt } from "@/lib/status-collapse";
import { dropLeadToolCalls, fetchPageThatShows, leadToolCalls } from "@/lib/lead-tool-calls";
import { isHiddenToolEvent } from "../../../shared/tool-visibility.ts";
import { formatTranscript } from "../../../shared/dictation.ts";
import { createEventBuffer } from "@/lib/event-buffer";
import { createInteractionRefetchTracker, mergeRefetchedInteractions } from "@/lib/interaction-refetch";
import { useCardDraft } from "@/lib/card-drafts";
import {
  TASK_STREAM_GAP_NOTICE,
  classifyReplayMeta,
  createIdHighWater,
} from "../../../shared/task-stream-resume.ts";
import { arrivedPastRebuildBoundary, invalidatesRebuiltSnapshot } from "@/lib/rebuilt-mask";
import { cleanPromptPane } from "@/lib/prompt-noise";
import { parseUserMessage, splitReferences, parseMessageSegments, normalizeDeliveredUserText, type MessageSegment } from "../../../shared/user-message.ts";
import { isHandoffReminderMarker, mapTextOutsideHandoffSpans } from "../../../shared/pipeline.ts";
import { isImageSourceMetaBreadcrumb, stripImagePlaceholders } from "../../../shared/attachments.ts";
import { AgentIcon } from "./AgentIcon";
import { HarnessPicker } from "./HarnessPicker";
import { harnessStatusTone } from "@/lib/launch-state";
import { AgentProfileCard } from "./AgentProfileCard";
import { AgentProfileDetailsDialog } from "./AgentProfileDetailsDialog";
import { AttachmentChips } from "./AttachmentChips";
import { BrowserShotsCard } from "@/components/browser/BrowserShotsCard";
import { SentFilesCard } from "./SentFilesCard";
import {
  ReferencesPicker,
  captureDroppedOrPastedItems,
} from "./ReferencesPicker";
import { PromptComposer, discoverAgentCapabilities, dictationProjectWords, projectNameOf, usePromptCapture, useAgentCapabilities, useSavedPrompts } from "./PromptComposer";
import { MessageHistoryPicker } from "./MessageHistoryPicker";
import { TerminalView } from "./TerminalView";
import { deriveTodoProgress, type TodoProgress } from "@/lib/todo-progress";
import { TodoProgressCard } from "./TodoProgressCard";
import { PlanDialog, PlanStatusBadge } from "./PlanDialog";
import { ASSISTANT_MD_COMPONENTS, ExternalLink, MD_URL_TRANSFORM, MdImageScopeContext, EMPTY_MD_IMAGE_SCOPE, type MdImageScope } from "./md-components";
import { MachineLabel, CommandOutputBody, MessageSegments, OpenManagerButton, ProjectNewsBlock, ToolRequestBlock, hasAuthoredContent, HandoffReminderBadge, managerCommandLines } from "./MessageSegments";
import { CompactionSummaryBlock } from "./CompactionSummaryBlock";
import { HandoffViewContext, stepNameFor, useHandoffView, type HandoffViewValue } from "@/components/handoff/handoff-context";
import { AssistantHandoffMessage, UserHandoffMarkdown } from "@/components/handoff/HandoffMessage";
import { handoffCardsEnabled, handoffUsage, indexLastHandoffEventByRun } from "@/lib/handoff-view";
import { SpeedPicker } from "./SpeedPicker";
import { refreshCrews } from "@/lib/crews";
import type { Crew } from "../../../shared/crew.ts";
import { parseBrowserShots } from "../../../shared/browser-tools.ts";
import { type GitNotice, gitNoticeText, parseGitNotice } from "../../../shared/crew-git.ts";
import { CREW_LEAD_LOOSE, CREW_TASK_STATUS_PREFIX, crewFileScopes, HELD_TEXT, heldFor, isCrewStatus, parseCrewTaskNotice, parseToolBlock, projectNewsBody } from "../../../shared/crew-lead.ts";
import { ChatTaskCard } from "@/components/projects/ChatTaskCard";
import { TaskFollowing } from "@/components/projects/TaskFollowing";
import { escapeCapped } from "../../../shared/terminal-text.ts";
import { importedSessionOf } from "../../../shared/imported-session.ts";

/** Layers that own an Escape before the panel or its search bar do: a modal
 *  dialog, an open popover, the floating quote pill. */
/** Narrower than this a page is no use beside the panel. */
const BROWSER_MIN_WIDTH = 360;

/** A step works in the browser of its pipeline's task. */
const browserOwnerOf = (task: Task): BrowserOwner => ({ kind: "task", id: task.pipelineParentId ?? task.id });

const ESCAPE_HIGHER_LAYERS = '[role="dialog"][aria-modal="true"], [data-popover-open], [data-quote-open]';

/**
 * Resolve a task's harness id to its underlying kind. Falls back to
 * claude-code when the id doesn't match any known harness (e.g. the alias
 * was just deleted) — every kind-keyed lookup downstream expects a valid
 * AgentKind, and claude-code is the safer default than codex.
 */
function harnessKindOf(harnessId: string, harnesses: Harness[]): AgentKind {
  return harnesses.find((h) => h.id === harnessId)?.kind ?? "claude-code";
}

/** The kinds with cards whose agent reads a message soon after a card got a no: Claude's turn ends with it, and the others take
 *  one while they work. Cursor and Rovo read it when the turn has ended. */
const READS_WHILE_WORKING: ReadonlySet<AgentKind> = new Set<AgentKind>(["claude-code", "fx", "opencode", "antigravity"]);

/** Whether a turn waits for the card. A question of a project's orchestrator holds nothing up. */
const holdsTurn = (it: PendingInteraction): boolean => !(it.kind === "ask_questions" && it.source === "crew");

/**
 * Whether an open card keeps the composer from sending. Claude's host holds a message typed while a question, permission or
 * plan card is open in its queue and sends it once the card is answered (plan §7.4, owner decision 9), so Claude is never
 * blocked; every other kind has nowhere to hold it (fx parks the turn on the card), so the draft can only be stashed.
 */
export function cardBlocksSend(kind: AgentKind, openCards: number): boolean {
  return openCards > 0 && kind !== "claude-code";
}

/**
 * Whether the extensions manager is for this task: a Claude Code task that runs an agent itself. A pipeline parent runs none,
 * and an account the list does not have (a deleted one) is not known to be Claude, whatever `harnessKindOf` falls back to.
 * A built-in harness has its kind as its id, so it is known before the list is in; any other account is `loading` until then
 * (the list always has the built-in ones, so an empty list is one that was not read yet).
 */
export function claudeExtensionsOf(task: Pick<Task, "agent" | "pipelineId"> & Partial<Pick<Task, "crewLeadOf">>, harnesses: readonly Pick<Harness, "id" | "kind">[]): "yes" | "no" | "loading" {
  // An orchestrator is started with Agetor's own server and nothing else.
  if (task.pipelineId || task.crewLeadOf) return "no";
  const claude: AgentKind = "claude-code";
  if (Object.hasOwn(AGENT_OPTIONS, task.agent)) return task.agent === claude ? "yes" : "no";
  if (harnesses.length === 0) return "loading";
  return harnesses.some((h) => h.id === task.agent && h.kind === claude) ? "yes" : "no";
}

/**
 * The commands and skills of the person, the repository and the plugins, by their `/name`. Claude has no built-in `/mcp`,
 * `/status`, `/login` and the like under the SDK, so one of these with such a name is what Claude runs.
 */
export function ownCommandNames(commands: readonly AvailableCommand[]): ReadonlySet<string> {
  return new Set(commands.filter((c) => c.source !== "builtin").map((c) => c.name));
}

/**
 * The manager tab a message opens instead of being sent: a Claude task's, with nothing but the command in it, or one of the
 * argument forms `managerSlashTarget` understands. `wait` while it is not known whether the task is one: the same text is a
 * message for another agent. A command of that name in `own` (`ownCommandNames`) is the person's, and goes to Claude; `own`
 * null is a list that could not be read, and the manager takes the command as it did before there was a list. `known` answers
 * whether the task's session has a server or connector of a name (`managerSlashTarget`).
 */
export function managerSlashOf(
  extensions: "yes" | "no" | "loading",
  text: string,
  references: readonly TaskReference[],
  own: ReadonlySet<string> | null,
  known?: (name: string) => boolean,
): ManagerSlashTarget | "wait" | null {
  const target = extensions !== "no" && references.length === 0 ? managerSlashTarget(text, known) : null;
  if (target !== null && own?.has(/^\S+/.exec(text.trim())![0])) return null;
  return target !== null && extensions === "loading" ? "wait" : target;
}

/**
 * The task the `/` list's discovery names (`api.listAgentCapabilities`): a Claude task with several repositories, whose session
 * runs at the task's workspace root, which the core reads too. Any other task's list is its folders' alone.
 */
export function capabilitiesTaskOf(task: Pick<Task, "id" | "multiRepo" | "repositories">, kind: AgentKind): string | null {
  return kind === "claude-code" && isMultiRepoTask(task) ? task.id : null;
}

/** Said when a manager command was kept in the box, see `managerSlashOf`. */
export const ACCOUNTS_LOADING_HINT = "The accounts are still loading. Try again in a moment.";
/** Said when the manager was opened and the message kept, because a list that decides could not be read, see `routeManagerSlash`. */
export const LISTS_UNREAD_HINT = "Nothing was sent: this task's commands or servers could not be read. The message is still here to try again.";
/** Shown while a manager command waits for the lists that decide, see `routeManagerSlash`. */
export const LOOKING_UP_HINT = "Looking up this command…";
/** Said when the lists came and what was pressed was not there any more as it was pressed. */
export const NOT_DONE_HINT = "Nothing was sent or opened: something changed while the command was looked up. Try again.";

/** What the manager would have shown for a command, in the words of the note that says it does not (`ownCommandRunNote`). */
const MANAGER_SCREEN: Record<ManagerTab, string> = {
  servers: "servers screen",
  plugins: "plugins screen",
  skills: "skills screen",
  permissions: "rules screen",
  hooks: "hooks screen",
  account: "account screen",
};

/**
 * What the message box says when a command of the task's own runs where a manager command of that name would have opened the
 * manager (owner decision: any own command wins, and the box says so): "Runs this repository's /permissions command, not
 * Agetor's rules screen."
 */
export function ownCommandRunNote(cmd: Pick<AvailableCommand, "name" | "source" | "kind">, target: ManagerSlashTarget): string {
  const whose = cmd.source === "project" ? "this repository's" : cmd.source === "plugin" ? "a plugin's" : "your own";
  const screen = target.intent === "login" ? "sign-in" : target.intent === "reload" ? "reload of plugins" : MANAGER_SCREEN[target.tab ?? "servers"];
  return `Runs ${whose} ${cmd.name} ${cmd.kind === "skill" ? "skill" : "command"}, not Agetor's ${screen}.`;
}

/** A message that runs a command of the task's own instead of opening the manager (`routeManagerSlash`), and what the box says. */
export interface OwnCommandRun {
  own: string;
}

export function isOwnCommandRun(r: SlashRoute): r is OwnCommandRun {
  return typeof r === "object" && r !== null && "own" in r;
}

/** A message the manager opens for although a list that decides could not be read: it may be one for Claude, so it is kept. */
export interface UnreadListRoute {
  unread: ManagerSlashTarget;
}

/** Where `routeManagerSlash` sends a message: the manager, nowhere yet, an own command, the manager with the message kept, or Claude. */
export type SlashRoute = ManagerSlashTarget | "wait" | OwnCommandRun | UnreadListRoute | null;

function isUnreadList(r: SlashRoute): r is UnreadListRoute {
  return typeof r === "object" && r !== null && "unread" in r;
}

/**
 * The own command a message runs where the manager would have opened (`managerSlashOf` without `commands`), with the note the box
 * shows; null when the message is no manager command, or none of `commands` takes its name.
 */
export function ownCommandRunOf(
  extensions: "yes" | "no" | "loading",
  text: string,
  references: readonly TaskReference[],
  commands: readonly AvailableCommand[] | null,
  known?: (name: string) => boolean,
): OwnCommandRun | null {
  if (commands === null) return null;
  const target = managerSlashOf(extensions, text, references, null, known);
  if (target === null) return null;
  const name = /^\S+/.exec(text.trim())![0];
  const cmd = commands.find((c) => c.source !== "builtin" && c.name === name);
  if (!cmd) return null;
  // While the account is loading the target is "wait"; the command's own words still name the screen it would have opened.
  const screen = target === "wait" ? managerSlashTarget(text, known) : target;
  return screen === null ? null : { own: ownCommandRunNote(cmd, screen) };
}

/**
 * The slash list of a Claude task: the manager's commands first, then what the agent has, without a second row of the same name.
 * A command of the person's, the repository's or a plugin's own with a manager command's name is listed in its place, and its
 * row says that it runs instead of the manager.
 */
export function withManagerCommands(commands: readonly AvailableCommand[]): AvailableCommand[] {
  const own = ownCommandNames(commands);
  const manager = MANAGER_SLASH_COMMANDS.filter((c) => !own.has(c.name));
  const names = new Set(manager.map((c) => c.name));
  const said = (c: AvailableCommand): AvailableCommand => {
    const target = c.source === "builtin" ? null : managerSlashTarget(c.name);
    if (target === null) return c;
    const note = ownCommandRunNote(c, target);
    return { ...c, description: c.description ? `${note} ${c.description}` : note };
  };
  return [...manager, ...commands.filter((c) => !names.has(c.name)).map(said)];
}

/**
 * Every name may be a server of the task's session: what a press asks before it reads the list, so a connector's name the
 * list has not been read for yet still reaches `routeManagerSlash`, which decides on the list read then.
 */
const anyServerName = (): boolean => true;

/** `known` of `managerSlashOf` for the names of a server list (`ServerRow.name`). */
function knownServerNames(names: readonly string[]): (name: string) => boolean {
  const set = new Set(names);
  return (name) => set.has(name);
}

/**
 * The names the Send button, the saved messages and the earlier turns show a manager command with: the task's servers as last
 * read for a message, or any name while none was read for this task, since a press reads the list then (`routeManagerSlash`).
 */
export function shownServerNames(read: { taskId: string; names: readonly string[] } | null, taskId: string): (name: string) => boolean {
  return read !== null && read.taskId === taskId ? knownServerNames(read.names) : anyServerName;
}

/**
 * What Enter takes for a manager command: any name may be a server, as `send()` asks, so a connector added since the last read
 * still opens the manager where nothing can be sent. A press reads the list, and a name it does not have is a message then.
 */
export function enterManagerSlash(
  extensions: "yes" | "no" | "loading",
  text: string,
  references: readonly TaskReference[],
  own: ReadonlySet<string> | null,
): ManagerSlashTarget | "wait" | null {
  return managerSlashOf(extensions, text, references, own, anyServerName);
}

/**
 * Holds the routing of a manager command for its task (`routeManagerSlash`): a second press of that task does not act twice,
 * and another task's press is not held by it. Null when the task's routing is already under way; else what lets go of it.
 */
export function holdSlashRouting(held: Set<string>, taskId: string): (() => void) | null {
  if (held.has(taskId)) return null;
  held.add(taskId);
  return () => void held.delete(taskId);
}

/**
 * How long a press waits for each list `routeManagerSlash` reads. One that has not come by then is one that cannot be read: the
 * manager opens, so nothing is sent on a guess, and the press never hangs.
 */
export const MANAGER_SLASH_READ_LIMIT_MS = 10_000;

/** `read`'s answer, or null when it fails or has not come in `limitMs`: its signal then ends it, which gives its connection back. */
function readWithin<T>(read: (signal: AbortSignal) => Promise<T | null>, limitMs: number): Promise<T | null> {
  return new Promise<T | null>((resolve) => {
    const late = new AbortController();
    const timer = setTimeout(() => {
      resolve(null);
      late.abort();
    }, limitMs);
    Promise.resolve()
      .then(() => read(late.signal))
      .then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        () => {
          clearTimeout(timer);
          resolve(null);
        },
      );
  });
}

/**
 * Where a message that may be a manager command goes, asked right before it goes: the command list of the task's folders is
 * read again then, so a command the person added a moment ago counts, and a list that was still loading or belongs to another
 * task does not decide it. A list that cannot be read, or does not come within `limitMs`, says nothing of what it would have
 * had: the answer is `{ unread }`, the manager opens at what the message names, nothing is sent, and the message stays.
 *
 * A command of the task's own with the name wins (owner decision), and the answer says which runs: `{ own }`, the note the box
 * shows when it sends the message.
 *
 * When a connector's name decides it (`/mcp reconnect claude.ai Example Drive` and not `… claude.ai keeps failing`), the
 * names of the task's servers are read then too (`readServers`). A name of one word after "claude.ai" is the manager's also
 * when that list cannot be read.
 */
export async function routeManagerSlash(
  extensions: "yes" | "no" | "loading",
  text: string,
  references: readonly TaskReference[],
  readOwn: (signal: AbortSignal) => Promise<readonly AvailableCommand[] | null>,
  readServers?: (signal: AbortSignal) => Promise<readonly string[] | null>,
  limitMs: number = MANAGER_SLASH_READ_LIMIT_MS,
): Promise<SlashRoute> {
  const candidate = managerSlashOf(extensions, text, references, null, anyServerName);
  if (candidate === null || candidate === "wait") return candidate;
  const nameDecides = managerSlashOf(extensions, text, references, null, () => false) === null;
  const [commands, servers] = await Promise.all([
    readWithin(readOwn, limitMs),
    nameDecides && readServers ? readWithin(readServers, limitMs) : Promise.resolve(null),
  ]);
  // Without the list, a name of several words may be a connector's.
  const nameUnknown = nameDecides && servers === null && managerSlashOf(extensions, text, references, null) === null;
  const known = servers !== null ? knownServerNames(servers) : nameUnknown ? anyServerName : undefined;
  const target = managerSlashOf(extensions, text, references, commands === null ? null : ownCommandNames(commands), known);
  if (target !== null && target !== "wait" && (commands === null || nameUnknown)) return { unread: target };
  return target ?? ownCommandRunOf(extensions, text, references, commands, known);
}

/**
 * What Enter does in the composer. A manager command opens the manager in every state, also before the first run and while a
 * card is open, because nothing is sent, and waits in every state while the account is not known. Otherwise the draft is
 * saved where it cannot be sent, and an archived task, whose saved messages are frozen, does nothing.
 */
export function composerEnterAction(s: { manager: ReturnType<typeof managerSlashOf>; canSend: boolean; modalPending: boolean; archived: boolean }): "manager" | "wait" | "send" | "save" | "nothing" {
  if (s.manager !== null) return s.manager === "wait" ? "wait" : "manager";
  if (s.canSend && !s.modalPending) return "send";
  return s.archived ? "nothing" : "save";
}

/** Stable empty-array reference for `RunEventList`'s `plans` prop on a task
 *  whose agent never produces plan records (codex, gemini — see
 *  docs/plans/cursor-plan-approval.md §3 for cursor's `createPlanToolCall`
 *  and docs/plans/claude-code-plan-mode-and-todo-tracker.md §2-3 for
 *  claude-code's `ExitPlanMode`). Reused instead of an inline `[]` literal
 *  so a re-render doesn't hand `RunEventList` a fresh identity for no
 *  reason. */
const NO_PLANS: TaskPlan[] = [];

/** Signature substrings of claude-code's `ExitPlanMode` native approval
 *  modal pane text — shared so `TmuxPromptCard`'s `isPlan` detection and
 *  `RunEventList`'s `latestPlanMarkdown`/plan-signature gating test the
 *  exact same pattern instead of two independently-maintained literals. */
const CLAUDE_PLAN_PROMPT_RE = /written up a plan|Would you like to proceed/i;

/**
 * `RunEvent` as held in the panel's local `events` state, tagged with a
 * client-assigned monotonic id. `id` here is always assigned by
 * `nextEventIdRef`/`prevEventIdRef` the moment an event is accepted into the
 * unified stream, purely so `rebuilt-mask.ts` can tell a genuinely NEW live
 * event apart from one observed before the JSONL snapshot was captured when
 * deciding whether the JSONL rebuild snapshot has gone stale —
 * it is NEVER the server's own event id, even when one is available (see
 * `dbId` below), since `rebuilt-mask.ts`'s ordering depends on this id space
 * being contiguous and monotonic per-connection.
 *
 * `dbId`, when present, is the REAL `run_events.id` row id. Every saved row
 * carries it — replayed frames, "Load earlier" pages and live frames alike
 * (the server stamps the stored id on each live send). Only an event the
 * server never saved lacks one (the live-only `interaction`/`subagent`
 * frames are consumed before they reach the window). It's what lets the
 * live-window trim (`EVENTS_WINDOW_MAX`) figure out a fresh `beforeId`
 * cursor after eating into previously-loaded earlier history: if the new
 * front-of-window event
 * carries a `dbId`, that becomes the new `earliestId`; if it doesn't (a
 * never-saved event at the front of the window), "Load earlier" has nothing
 * reliable to page from and hides until the next snapshot or fresh connect
 * re-seeds `earliestId` from `replay_meta`.
 */
type StreamEvent = RunEvent & { id: number; dbId?: number };

/**
 * Resolved display data for the pipeline strip (`run-panel-pipeline-strip`)
 * a step or helper task's panel renders under its header, fetched from the
 * parent pipeline task via `api.getPipelineRun`. See `RunPanelBody`'s
 * `pipelineStripCacheRef` / `pipelineStrip` state for how this is fetched and
 * cached. A helper names the step that asked for it and the persona it runs
 * as ({@link helperStripNames}); it is not a step of the graph itself.
 *
 * `stepIndex`/`stepTotal` back the D7 "(k/N)" suffix (`docs/plans/
 * pipelines.md` line 209): `stepTotal` is the frozen graph's step count,
 * and `stepIndex` is this step's 1-based POSITION WITHIN THE GRAPH (not an
 * execution ordinal) — a cycle can revisit the same step several times, and
 * indexing by `pipelineRun.history` position produced nonsensical values
 * like "(7/3)" for a step's 7th execution in a 3-step graph. `null` when the
 * step id can't be found in the graph (or there's no graph yet).
 */
export type PipelineStripInfo =
  | { kind: "step"; pipelineName: string; stepName: string; stepIndex: number | null; stepTotal: number }
  | { kind: "helper"; stepName: string; personaName: string };

/** The words of a step or helper task's pipeline strip, resolved or not. */
export function PipelineStripText({
  state,
  helper,
}: {
  state: PipelineStripInfo | "loading" | "error" | "missing" | null;
  /** Whether the open task is a helper — what the unresolved wordings say. */
  helper: boolean;
}) {
  if (state === "missing") {
    return <>{helper ? "Helper for a pipeline whose task no longer exists" : "Part of a pipeline whose task no longer exists"}</>;
  }
  // The second half: the panel is one instance and resets this state in an
  // effect, so the first render after a task switch still holds the previous
  // task's strip, which must not caption a helper as a step or the reverse.
  if (!state || state === "loading" || state === "error" || (state.kind === "helper") !== helper) {
    return <>{helper ? "Helper for a pipeline step" : "Part of a pipeline"}</>;
  }
  if (state.kind === "helper") {
    return (
      <>
        Helper for step <strong className="font-semibold">{state.stepName}</strong> · persona{" "}
        <strong className="font-semibold">{state.personaName}</strong>
      </>
    );
  }
  return (
    <>
      Part of pipeline <strong className="font-semibold">{state.pipelineName}</strong> · step{" "}
      <strong className="font-semibold">{state.stepName}</strong>
      {state.stepIndex !== null && state.stepTotal > 0 ? ` (${state.stepIndex}/${state.stepTotal})` : null}
    </>
  );
}

interface Props {
  /** When null, the panel slides off-screen and unmounts after the exit animation. */
  task: Task | null;
  /** Pin the current user message while its response scrolls (default mode). */
  stickyUserMessages: boolean;
  agents: AgentStatus[];
  /** Registered harnesses — needed so the panel's agent dropdown can list
   *  every known harness (built-ins + aliases). */
  harnesses: Harness[];
  /** Harness account stacks, for the active-account line and switch notice. */
  stacks?: HarnessStack[];
  /** Account cooldowns (one row per account and, for a per-model limit, per
   *  model) — marks cooling members in the stacked account picker. */
  limitStates?: HarnessLimitState[];
  /** Opens Settings → Harnesses (the exhausted banner's "Open Harnesses"). */
  onOpenSettingsHarnesses?: () => void;
  /** Start a Run for this task. Backs the all-exhausted banner's "Run now"
   *  action (a manual run forces a cooling account and resets the attempt
   *  cap). Omitted in standalone/test renders. A returned promise drives the
   *  button's in-flight guard. */
  onRunTask?: (task: Task) => void | Promise<void>;
  /** Saved agent profiles — resolves the header chip (`resolveTaskProfileDisplay`)
   *  and, in Task details, whether the agent/mode/model/effort(/fast/max)
   *  controls are locked (`task.agentProfileId != null`). `null` means the
   *  first `GET /agent-profiles` fetch hasn't succeeded yet (see
   *  `useAgentProfiles`'s `loaded` flag) — `resolveTaskProfileDisplay` never
   *  reports `deleted` in that state, so a bound task's chip can't flash
   *  "(deleted)" while loading or after a failed fetch. */
  profiles: AgentProfile[] | null;
  /** Optimistically merges partial fields into this task in the parent's
   *  `tasks` state (e.g. after detaching an agent profile) — mirrors the
   *  `unread`-only merge App.tsx already does on mark-seen, never a
   *  wholesale Task replace (would revert a concurrent optimistic patch). */
  onTaskFieldsChanged?: (taskId: string, partial: Partial<Task>) => void;
  /** "Manage agents…" — wired to the task-details Detach hint's sibling
   *  affordance and the header chip, mirroring `NewTaskForm`'s own prop. */
  onOpenSettingsAgents: (profileId?: string) => void;
  agentModels: AgentModelMap;
  /** Per-harness model catalog (fx account-scoped) — see `HarnessModelMap`
   *  on the api client. Preferred over `agentModels` for the task's own
   *  harness id wherever the panel resolves the model picker's options. */
  harnessModels: Record<string, { id: string; label?: string }[]>;
  /** Force a fresh discovery probe (one harness, or every enabled harness
   *  when omitted) then refetch both model maps. Threaded down to
   *  `TaskDetails`' inline editor for the same manual-↻ affordance
   *  NewTaskForm has; the SSE `agent_models_changed` path keeps both maps
   *  fresh regardless, so this is a convenience, not the only freshness
   *  source. */
  onRefreshModels: (harnessId?: string) => Promise<void>;
  homeDir: string;
  onClose: () => void;
  /** Open the git diff viewer for the given task. */
  onShowDiff: (task: Task, repo?: string | null) => void;
  onArchive: (t: Task) => void;
  onUnarchive: (t: Task) => void;
  /** Open GitHubDialog's New-PR composer prefilled for this task — see the
   *  "Open PR" chip below. Owned by App so the dialog stays a single
   *  App-level singleton instead of one instance per task panel. */
  onOpenPullRequest: (prefill: GitHubPullPrefill) => void;
  /** Open GitHubDialog directly on the PR detail subpage for this task's
   *  `prUrl` — see the header "View PR" affordance below. Same App-level-
   *  singleton ownership rationale as `onOpenPullRequest`. */
  onViewPullRequest: (input: { projectPath: string; prUrl: string }) => void;
  /** Open GitHubDialog directly on the issue detail subpage for this task's
   *  `issueUrl` — see the header "View issue" affordance below. Same
   *  App-level-singleton ownership rationale as `onOpenPullRequest`. */
  onViewIssue: (input: { projectPath: string; issueUrl: string }) => void;
  /** Opens the pipeline run view for a pipeline task — a step task's own
   *  `pipelineParentId`, or a pipeline-parent task's own `id`. Backs the
   *  "Open pipeline" button in the pipeline strip (see D7,
   *  `docs/plans/pipelines.md`). Defaults to a no-op so `RunPanel` compiles
   *  and renders standalone before `App.tsx` threads the real handler. */
  onOpenPipeline?: (parentTaskId: string) => void;
}

/** No-op default for `Props.onOpenPipeline` — module-level so it's a stable
 *  reference across renders (never triggers a memoized child to re-render
 *  just because the caller omitted the prop). */
function noOpOpenPipeline(): void {}

const STATUS_VARIANT: Record<Run["status"], "default" | "secondary" | "outline" | "destructive"> = {
  running: "default",
  succeeded: "secondary",
  cancelled: "outline",
  orphaned: "outline",
  failed: "destructive",
};

export const EXIT_DURATION_MS = 250;

// Distance-from-bottom (px) below which the log counts as "near bottom" for
// auto-scroll purposes. Shared by the onScroll handler and the ResizeObserver
// pin effect below — the two heuristics must not drift apart, or a user
// parked just past one threshold but within the other would see the pin
// fire inconsistently depending on which path last updated `nearBottomRef`.
const NEAR_BOTTOM_PX = 80;
/** How far above the bottom the transcript must be scrolled before the
 *  "Jump to latest" button shows. */
const JUMP_LATEST_PX = 600;

// Upper bound on how long the git-status and PR-mergeability fetches (each
// declared further down `RunPanelBody`) wait behind the SSE subscription's
// first `replay_meta` frame before firing anyway — see `markStreamReady`/
// `awaitStreamReady` near `runsLoaded`. A dead task (no SSE endpoint
// reachable at all) or an unusually slow replay must not starve those
// fetches forever; 400ms is comfortably above a normal replay's latency
// while still well inside "the switch burst" the deferral exists to avoid.
const STREAM_READY_FALLBACK_MS = 400;

// Computed once at module load — see `lib/platform.ts`; used by the Cmd/Ctrl+F handler below.
const IS_MAC_PLATFORM = isMacPlatform();

function formatDuration(r: Run): string {
  const end = r.endedAt ?? Date.now();
  const ms = end - r.startedAt;
  if (ms < 1000) return `${ms}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m${s % 60}s`;
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

// fx's usage payload (`FxUsagePayload`, imported from shared/types.ts) and
// its parse/merge/format helpers now live in `@/lib/fx-usage` — pure, no
// React, shared with bun-side tests.

/**
 * The per-run usage / fx provider / title / recovery values folded from a
 * task's status sentinels, each keyed by `runId` (see the memo in
 * `RunPanelBody` for the merge rules). The usage sentinel is fed by fx,
 * cursor, OpenCode, copilot and antigravity; the other three by fx alone, so
 * the scan is skipped outright for every other kind.
 */
export function runStatusSentinels(events: readonly RunEvent[], kind: AgentKind) {
  const usageByRunId = new Map<string, FxUsagePayload>();
  const providerByRunId = new Map<string, string>();
  const titleByRunId = new Map<string, string>();
  const recoveryByRunId = new Map<string, FxRecoveryPayload>();
  const maps = { usageByRunId, providerByRunId, titleByRunId, recoveryByRunId };
  if (kind !== "fx" && kind !== "cursor" && kind !== "opencode" && kind !== "copilot" && kind !== "antigravity") {
    return maps;
  }
  for (const e of events) {
    if (e.stream !== "status") continue;
    if (e.data.startsWith(FX_USAGE_STATUS_PREFIX)) {
      const parsed = parseFxUsage(e.data.slice(FX_USAGE_STATUS_PREFIX.length));
      if (!parsed) continue;
      // `agy` reports `used: 0` right after opening a session, before any
      // prompt: that is not a reading, so it draws no chip.
      if (kind === "antigravity" && parsed.used === 0 && !parsed.turn) continue;
      usageByRunId.set(e.runId, mergeFxUsage(usageByRunId.get(e.runId), parsed));
    } else if (kind !== "fx") {
      continue;
    } else if (e.data.startsWith(FX_PROVIDER_STATUS_PREFIX)) {
      const value = e.data.slice(FX_PROVIDER_STATUS_PREFIX.length).trim();
      if (value) providerByRunId.set(e.runId, value);
    } else if (e.data.startsWith(FX_SESSION_TITLE_STATUS_PREFIX)) {
      const value = e.data.slice(FX_SESSION_TITLE_STATUS_PREFIX.length).trim();
      if (value) titleByRunId.set(e.runId, value);
    } else if (e.data.startsWith(FX_RECOVERY_STATUS_PREFIX)) {
      const parsed = parseFxRecoveryPayload(e.data.slice(FX_RECOVERY_STATUS_PREFIX.length));
      if (parsed) recoveryByRunId.set(e.runId, parsed);
    }
  }
  return maps;
}

/**
 * Right-side overlay that shows a task's run history + the live log of the
 * selected run. Renders as a fixed-position panel with a blurred backdrop so
 * the kanban behind it stays visible but de-emphasized. The panel keeps the
 * last task mounted during the exit animation so the slide-out doesn't snap.
 */
export const RunPanel = memo(function RunPanel({ task, stickyUserMessages, agents, harnesses, stacks = [], limitStates = [], onOpenSettingsHarnesses, profiles, onOpenSettingsAgents, onRunTask, agentModels, harnessModels, onRefreshModels, homeDir, onTaskFieldsChanged, onClose, onShowDiff, onArchive, onUnarchive, onOpenPullRequest, onViewPullRequest, onViewIssue, onOpenPipeline = noOpOpenPipeline }: Props) {
  // `mountedTask` lags behind `task` so that when the parent sets task → null
  // we keep rendering the old contents while the exit animation plays.
  const [mountedTask, setMountedTask] = useState<Task | null>(task);
  const [open, setOpen] = useState<boolean>(!!task);
  // Synchronously-written mirror of `open` for listeners that must not
  // outlive the close: `open` itself only flips on a re-render scheduled
  // from a passive effect (the `[task]` effect below calls `setOpen(false)`
  // from inside a passive effect, which is default-priority, not sync), so
  // it can land at least one scheduler task after App's `selectedIdRef` has
  // already gone null. `openRef` is written at the same moment as the
  // `setOpen` call it mirrors, so a listener that reads it sees the close
  // immediately instead of racing the deferred re-render.
  const openRef = useRef(false);

  // User-resizable width, persisted in localStorage (`panel-width.ts`).
  // Resolved synchronously in the initializer — an effect-time read would
  // paint the default width first and snap. Live drag frames update only
  // this local state; the committed value (drag end / keyboard / reset) is
  // also written to storage.
  const [width, setWidth] = useState<number>(() => readPanelWidth(window.innerWidth));
  const [resizing, setResizing] = useState(false);
  const dragRef = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);
  // The user's chosen width, independent of the current viewport clamp —
  // shrinking the window squeezes `width` down (resize listener below) but
  // re-growing it restores this preference rather than the squeezed value.
  const preferredWidthRef = useRef(width);

  const commitWidth = useCallback((w: number) => {
    preferredWidthRef.current = w;
    setWidth(w);
    writePanelWidth(w);
  }, []);

  // The browser stands left of the panel, which makes room for it.
  const browserOpen = useBrowserOpen(mountedTask && browserOwnerOf(mountedTask));
  useBrowserPlace(open && mountedTask ? browserOwnerOf(mountedTask) : null, mountedTask?.crewId ?? null);
  const shownWidth = browserOpen ? Math.max(RUN_PANEL_MIN_WIDTH, Math.min(width, window.innerWidth - BROWSER_MIN_WIDTH)) : width;

  // Single owner for every non-React consumer of the width: publish it as a
  // CSS custom property on the document root. The Toaster's offset reads
  // `var(--run-panel-width)` instead of threading the value through App —
  // no mirror state, and any future consumer is a zero-prop CSS read.
  useEffect(() => {
    document.documentElement.style.setProperty("--run-panel-width", `${shownWidth}px`);
    return () => {
      document.documentElement.style.removeProperty("--run-panel-width");
    };
  }, [shownWidth]);

  // Re-clamp when the window resizes, so state can never disagree with the
  // rendered width (the CSS `max-w-[90vw]` on the `<aside>` would otherwise
  // win silently and leave stale numbers in the CSS variable above —
  // off-screen toasts on a persisted-wide panel in a shrunken window).
  useEffect(() => {
    const onResize = () => setWidth(clampPanelWidth(preferredWidthRef.current, window.innerWidth));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const onResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    dragRef.current = { pointerId: e.pointerId, startX: e.clientX, startWidth: width };
    e.currentTarget.setPointerCapture(e.pointerId);
    setResizing(true);
  };
  const onResizePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || e.pointerId !== drag.pointerId) return;
    // Panel is anchored to the right edge, so dragging LEFT grows it.
    setWidth(clampPanelWidth(drag.startWidth + (drag.startX - e.clientX), window.innerWidth));
  };
  const onResizePointerEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || e.pointerId !== drag.pointerId) return;
    dragRef.current = null;
    setResizing(false);
    // Recompute from the event rather than reading `width` — the last
    // pointermove's setState may not have flushed into this closure yet.
    commitWidth(clampPanelWidth(drag.startWidth + (drag.startX - e.clientX), window.innerWidth));
  };
  const onResizeKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    // Handle sits on the panel's LEFT edge: ArrowLeft moves it left = wider.
    const delta = e.key === "ArrowLeft" ? 32 : e.key === "ArrowRight" ? -32 : 0;
    if (delta === 0) return;
    e.preventDefault();
    commitWidth(clampPanelWidth(width + delta, window.innerWidth));
  };

  useEffect(() => {
    if (task) {
      setMountedTask(task);
      // Defer the open flip to the next frame so the panel mounts at
      // translate-x-full first, then animates to translate-x-0. Cancel on
      // cleanup: without this, a pending rAF from a truthy run can fire AFTER
      // a later task→null run set open=false, wedging the panel open (open=true
      // while task=null, so every close path's setSelected(null) is a no-op).
      // The 2s kanban poll re-creates `selected` — and so re-runs this effect —
      // every tick, which is what made the bug intermittent.
      const raf = requestAnimationFrame(() => {
        openRef.current = true;
        setOpen(true);
      });
      return () => cancelAnimationFrame(raf);
    }
    openRef.current = false;
    setOpen(false);
  }, [task]);

  // After the exit animation completes, drop the mountedTask so we don't keep
  // a stale subscription / poll loop alive. The timer is cancelled if the user
  // re-opens the panel before it fires.
  useEffect(() => {
    if (open || !mountedTask) return;
    const t = setTimeout(() => setMountedTask(null), EXIT_DURATION_MS);
    return () => clearTimeout(t);
  }, [open, mountedTask]);

  // Escape closes the panel — but only when no higher-priority dismissable
  // layer is up: a modal Dialog (confirm, edit, settings —
  // each renders `[role="dialog"][aria-modal="true"]`), an open search-select
  // / multi-search-select popover (marked with `[data-popover-open]`), the
  // floating quote pill (marked with `[data-quote-open]` — see
  // QuoteSelectionButton), or the in-panel message search bar (marked with
  // `[data-search-open]` — see RunPanelBody). Esc peels one layer at a time,
  // top down.
  //
  // Note: stopPropagation/stopImmediatePropagation can't help here because
  // both the panel and the popovers attach to `document`, so DOM markers
  // are the order-independent way to coordinate the handoff.
  //
  // An Escape that a layer already handled arrives `defaultPrevented`, and
  // that alone is enough to bail: a popover listening on the textarea (the
  // `@` autocomplete, `/` autocomplete) dismisses itself in the same event,
  // and its marker can already be gone by the time this bubble-phase
  // listener runs — React may flush the dismiss between the two listeners.
  // Under load that closed the whole panel on the first Escape (reproduced
  // 2/8 in e2e/at-file-autocomplete.spec.ts with every core busy).
  // dialog.tsx bails the same way.
  //
  // onClose is captured into a ref because the parent passes an inline arrow
  // function — depending on it directly would tear down + re-add the listener
  // on every kanban poll (every 2s).
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (e.defaultPrevented) return;
      if (document.querySelector(`${ESCAPE_HIGHER_LAYERS}, [data-search-open], ${BOARD_DRAG_SELECTOR}`)) return;
      e.preventDefault();
      onCloseRef.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  if (!mountedTask) return null;

  return (
    <>
      <button
        type="button"
        aria-label="Close task panel"
        onClick={onClose}
        className={cn(
          // Deliberately NO backdrop blur utility: a full-window backdrop filter makes
          // WebKit re-blur the entire board every frame anything beneath it
          // repaints or animates (an awaiting card's glow, a poll-driven
          // re-render) for as long as the panel is open — i.e. exactly while
          // the user sits watching a run. A slightly denser plain scrim gives
          // the same "focus on the panel" read for zero per-frame cost.
          "fixed inset-0 z-30 bg-background/50 transition-opacity duration-200",
          open ? "opacity-100" : "pointer-events-none opacity-0",
        )}
      />
      <aside
        style={{ width: shownWidth }}
        // Only while open: the aside stays mounted for the exit slide. Dictation reads it to tell that the panel is the layer
        // above a field that is not inside it (an Escape then closes the panel, not the recording: lib/dictation/escape-layer.ts).
        data-run-panel-open={open ? "" : undefined}
        className={cn(
          "fixed right-0 top-0 z-40 flex h-full max-w-[90vw] flex-col border-l border-border/60 bg-card shadow-2xl transition-transform duration-300 ease-out",
          open ? "translate-x-0" : "translate-x-full",
        )}
      >
        {/* Resize handle on the panel's left edge. `touch-none` so pointer
            capture isn't hijacked by scroll gestures; `select-none` plus the
            pointerdown preventDefault keep a drag from starting a text
            selection in the transcript underneath. */}
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize task panel"
          aria-valuenow={width}
          aria-valuemin={RUN_PANEL_MIN_WIDTH}
          tabIndex={0}
          data-testid="run-panel-resize"
          onPointerDown={onResizePointerDown}
          onPointerMove={onResizePointerMove}
          onPointerUp={onResizePointerEnd}
          onPointerCancel={onResizePointerEnd}
          onDoubleClick={() => commitWidth(clampPanelWidth(RUN_PANEL_DEFAULT_WIDTH, window.innerWidth))}
          onKeyDown={onResizeKeyDown}
          title="Drag to resize · double-click to reset"
          className={cn(
            "absolute inset-y-0 left-0 z-10 w-1.5 cursor-col-resize touch-none select-none outline-none transition-colors",
            "hover:bg-primary/40 focus-visible:bg-primary/40",
            resizing && "bg-primary/50",
          )}
        />
        {browserOpen && (
          // Over all the room there is left of the panel, below the app bar.
          <div className="absolute bottom-0 right-full top-[40px] flex border-r border-border/60 shadow-2xl" style={{ width: `calc(100vw - ${shownWidth}px)` }}>
            <BrowserPanel key={mountedTask.pipelineParentId ?? mountedTask.id} owner={browserOwnerOf(mountedTask)} crewId={mountedTask.crewId ?? null} active={open} onClose={() => setBrowserOpen(browserOwnerOf(mountedTask), false)} />
          </div>
        )}
        <RunPanelBody
          task={mountedTask}
          stickyUserMessages={stickyUserMessages}
          agents={agents}
          harnesses={harnesses}
          stacks={stacks}
          limitStates={limitStates}
          onOpenSettingsHarnesses={onOpenSettingsHarnesses}
          onRunTask={onRunTask}
          profiles={profiles}
          onOpenSettingsAgents={onOpenSettingsAgents}
          agentModels={agentModels}
          harnessModels={harnessModels}
          onRefreshModels={onRefreshModels}
          homeDir={homeDir}
          onTaskFieldsChanged={onTaskFieldsChanged}
          open={open}
          openRef={openRef}
          onClose={onClose}
          onShowDiff={onShowDiff}
          onArchive={onArchive}
          onUnarchive={onUnarchive}
          onOpenPullRequest={onOpenPullRequest}
          onViewPullRequest={onViewPullRequest}
          onViewIssue={onViewIssue}
          onOpenPipeline={onOpenPipeline}
        />
      </aside>
    </>
  );
});

/** The array of the last render while it holds the same items, so that nothing is made again for a new array of them. */
function useSameItems<T>(next: T[]): T[] {
  const last = useRef(next);
  if (!sameItems(last.current, next)) last.current = next;
  return last.current;
}

/** What makes a `RunPanelBody` the chat of a project. */
interface ProjectChatMode {
  crew: Crew;
  /** Shown in place of a transcript before the first message. */
  empty: React.ReactNode;
  barSlot: HTMLElement | null;
}

export interface ProjectChatProps extends Pick<Props, "stickyUserMessages" | "agents" | "harnesses" | "agentModels" | "harnessModels" | "onRefreshModels" | "onTaskFieldsChanged" | "onOpenSettingsHarnesses" | "homeDir"> {
  /** Harness account stacks: where the orchestrator's account is in one. */
  stacks: HarnessStack[];
  crew: Crew;
  /** The project's orchestrator. */
  lead: Task;
  /** No task panel is over the chat: the keys and the reply box are the chat's. */
  active: boolean;
  empty: React.ReactNode;
  /** Where the project's header has room for `ProjectChatBar`; null until it is there. */
  barSlot: HTMLElement | null;
}

const NO_LIMITS: HarnessLimitState[] = [];
const NO_PROFILES: AgentProfile[] = [];
const doNothing = (): void => {};

/**
 * The chat with a project's orchestrator (docs/architecture/crew-lead.md): the
 * same conversation and send box as a task's panel, without what only a task
 * has. Mount it under `key={lead.id}`.
 */
export const ProjectChat = memo(function ProjectChat({ crew, lead, active, empty, barSlot, ...shared }: ProjectChatProps) {
  const activeRef = useRef(active);
  activeRef.current = active;
  const chat = useMemo(() => ({ crew, empty, barSlot }), [crew, empty, barSlot]);
  const { onTaskFieldsChanged } = shared;
  const retry = async () => {
    try {
      const { agent, column, harnessState } = await api.retryCrewLead(crew.id);
      onTaskFieldsChanged?.(lead.id, { agent, column, harnessState });
    } catch (e) {
      toast.error("Couldn't run the orchestrator", { description: e instanceof Error ? e.message : String(e) });
    }
  };
  return (
    <div data-project-chat="" className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="project-chat">
      <RunPanelBody
        {...shared}
        task={lead}
        chat={chat}
        open={active}
        openRef={activeRef}
        onRunTask={retry}
        limitStates={NO_LIMITS}
        profiles={NO_PROFILES}
        onOpenSettingsAgents={doNothing}
        onClose={doNothing}
        onShowDiff={doNothing}
        onArchive={doNothing}
        onUnarchive={doNothing}
        onOpenPullRequest={doNothing}
        onViewPullRequest={doNothing}
        onViewIssue={doNothing}
        onOpenPipeline={doNothing}
      />
    </div>
  );
});

/**
 * The chat's part of the project's header: who leads it, what it is doing, and
 * the search. `ProjectMain` gives the header its one line and the widths (of
 * the header, in rem) at which things here give way to keep it.
 */
function ProjectChatBar({ crew, lead, status, onStop, searchOpen, onSearch, harnesses, stacks, agents, agentModels, harnessModels, onTaskFieldsChanged }: {
  crew: Crew;
  lead: Task;
  status: TaskPanelStatus;
  onStop: (() => void) | null;
  searchOpen: boolean;
  onSearch: () => void;
  stacks: HarnessStack[];
} & Pick<Props, "harnesses" | "agents" | "agentModels" | "harnessModels" | "onTaskFieldsChanged">) {
  // Another harness takes over when the turn under way has ended. The lists show it from the moment it is picked.
  const waits = crew.leadNext !== null && crew.leadNext.agent !== lead.agent;
  const pick = waits ? crew.leadNext! : lead;
  const { agent } = pick;
  const kind = harnessKindOf(agent, harnesses);
  const model = pick.model ?? DEFAULT_MODEL[kind];
  const loggedIn = agents.find((a) => a.harnessId === agent)?.loggedIn ?? null;
  const models = useMemo(
    () => mergedModels(kind, agent, agentModels, harnessModels, model, loggedIn),
    [kind, agent, agentModels, harnessModels, model, loggedIn],
  );
  const efforts = useMemo(() => effortOptionsFor(kind, model, models), [kind, model, models]);
  const effort = pick.effort ?? resolveDefaultEffort(kind, model, models) ?? "";
  const effortRows = !effort || efforts.some((e) => e.id === effort) ? efforts : [...efforts, { id: effort, label: effortLabelFor(effort) }];
  const archived = lead.archivedAt != null;
  // Its place in a stack and the way to the next account take room of their own.
  const stacked = stackPositionFor(stacks, agent) !== null;
  const harnessLabelId = useId();
  const selectable = useMemo(
    () => harnesses.filter((h) => h.id === agent || h.id === lead.agent || h.enabled),
    [harnesses, agent, lead.agent],
  );

  const save = async (patch: { agent?: string; model?: string; effort?: string | null }) => {
    try {
      const updated = await api.openCrewLead(crew.id, patch);
      onTaskFieldsChanged?.(lead.id, { agent: updated.agent, model: updated.model, effort: updated.effort, speed: updated.speed });
      if (waits || (patch.agent !== undefined && patch.agent !== updated.agent)) await refreshCrews();
    } catch (e) {
      toast.error("Couldn't change the orchestrator", { description: e instanceof Error ? e.message : String(e) });
    }
  };
  const pickModel = (next: string) => {
    const keeps = pick.effort !== null && retainableEffortsFor(kind, next, models, pick.effort).has(pick.effort);
    void save({ model: next, ...(keeps ? {} : { effort: resolveDefaultEffort(kind, next, models) ?? null }) });
  };
  const says = status.kind === "waiting" || status.kind === "running" || status.kind === "failed" || status.kind === "stopped";
  return (
    <div data-project-chat="" data-in-stack={stacked ? "" : undefined} className="flex min-w-0 flex-1 items-center gap-1.5" data-testid="project-chat-bar">
      {/* The effort gives way before the model: its list is wider than most of what is picked in it. */}
      <div className={cn("flex min-w-0 items-center gap-1.5 [&>div:last-of-type]:shrink-[3] [&>div]:min-w-0", stacked && "[&>div:last-of-type]:min-w-12 [&>div:has(>[data-testid=lead-model])]:min-w-16")}>
        <span id={harnessLabelId} className="sr-only">Harness of the orchestrator</span>
        <HarnessPicker
          testId="lead-harness"
          labelId={harnessLabelId}
          className="max-w-[11rem] shrink-0"
          triggerClassName="h-7 gap-1.5 bg-transparent px-2 text-xs"
          triggerLabelClassName="[@container_(max-width:66rem)]:sr-only"
          popoverMinWidth={240}
          value={agent}
          disabled={archived}
          onChange={(next) => {
            if (next !== agent) void save({ agent: next });
          }}
          harnesses={selectable}
          agents={agents}
          stacks={stacks}
          statusTone={(id) => harnessStatusTone(agents.find((a) => a.harnessId === id))}
        />
        {/* Not while another harness waits: that one takes over at the end of the turn. */}
        {!waits && <SwitchAccountControl part="button" task={lead} stacks={stacks} harnesses={harnesses} onTaskFieldsChanged={onTaskFieldsChanged} />}
        <Select
          aria-label="Model of the orchestrator"
          data-testid="lead-model"
          className="h-7 max-w-[13rem] text-ellipsis pl-2 pr-6 text-xs"
          value={model}
          disabled={archived}
          onChange={(e) => pickModel(e.target.value)}
        >
          {models.map((m) => <option key={m.id} value={m.id} title={m.unlisted ? m.hint : undefined}>{m.label}</option>)}
        </Select>
        {effortRows.length > 0 && (
          <Select
            aria-label="Effort of the orchestrator"
            data-testid="lead-effort"
            className="h-7 max-w-[9rem] text-ellipsis pl-2 pr-6 text-xs"
            value={effort}
            disabled={archived}
            onChange={(e) => void save({ effort: e.target.value })}
          >
            {effortRows.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
          </Select>
        )}
        <span role="status" className="min-w-0 truncate text-xs text-muted-foreground">{waits ? "after this turn" : ""}</span>
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        {crew.leadStarts > 0 && (
          <span
            data-testid="lead-starts"
            className={cn(
              "whitespace-nowrap text-xs tabular-nums",
              crew.maxStarts !== null && crew.leadStarts >= crew.maxStarts ? "text-warning" : "text-muted-foreground",
              stacked && "[@container_(max-width:64rem)]:sr-only",
            )}
            title="Tasks the orchestrator started since you last wrote to it"
          >
            {crew.leadStarts}{crew.maxStarts === null ? "" : ` of ${crew.maxStarts}`}<span className="[@container_(max-width:66rem)]:sr-only"> started</span>
          </span>
        )}
        {/* On less room the bar under the header says alone that something waits, and Stop, while it is there, that it works. */}
        {says && <TaskStatusPill
          status={status}
          todo={null}
          className={cn(
            "pt-0",
            status.kind === "waiting" && (stacked ? "[@container_(max-width:64rem)]:sr-only" : "[@container_(max-width:52.99rem)]:sr-only"),
            status.kind === "running" && stacked && onStop && "[@container_(max-width:48rem)]:sr-only",
          )}
          sinceClassName={stacked ? "[@container_(max-width:64rem)]:sr-only" : undefined}
          labelClassName={cn(
            status.since != null && (stacked ? "[@container_(max-width:64rem)]:sr-only" : "[@container_(max-width:52.99rem)]:sr-only"),
            status.since == null && stacked && "[@container_(max-width:48rem)]:sr-only",
          )}
        />}
        {onStop && (
          <Button size="sm" variant="outline" title="Stop" className="h-7 gap-1.5 px-2 text-danger hover:text-danger" onClick={onStop} data-testid="lead-stop">
            <Square className="size-3" aria-hidden /> <span className="[@container_(max-width:66rem)]:sr-only">Stop</span>
          </Button>
        )}
        <Tooltip align="end" label="Search this chat">
          <Button size="icon" variant="ghost" className="size-7" aria-label="Search this chat" aria-expanded={searchOpen} onClick={onSearch}>
            <Search className="size-4" />
          </Button>
        </Tooltip>
      </div>
    </div>
  );
}

/**
 * Voice dictation delivery into the send box (docs/plans/agetor-whisper.md
 * §7.4). The pure rules live here so they can be exercised without rendering
 * the panel.
 *
 * `joinDictatedText` is the server's `drafts.append` rule (`backlog-ops.ts`):
 * a draft with text gets a blank line and the transcript after it, an empty
 * one takes the transcript as it is.
 */
export function joinDictatedText(existing: string, text: string): string {
  return existing.trim() ? `${existing}\n\n${text}` : text;
}

/** What `adoptDictatedDraft` decided for the composer. */
export type DictationAdoption =
  | { kind: "server"; draft: TaskDraft | null }
  | { kind: "local"; text: string };

/**
 * The run panel opened a task while the server was appending a transcript to
 * its draft (§7.4 rule 4). An untouched composer takes the server's draft; one
 * the user has edited keeps its own text, with the transcript added unless it
 * is already there.
 */
export function adoptDictatedDraft(
  pristine: boolean,
  currentText: string,
  text: string,
  serverDraft: TaskDraft | null,
): DictationAdoption {
  if (pristine) return { kind: "server", draft: serverDraft };
  if (!text.trim() || draftEndsWithDictation(currentText, text)) return { kind: "local", text: currentText };
  return { kind: "local", text: joinDictatedText(currentText, text) };
}

/**
 * Is `text` already the last thing in the composer? The panel's own append and
 * the server's `drafts.append` both join with a blank line, so the dictated
 * words are the last paragraph (or the whole draft). A plain `includes` took
 * a short transcript ("yes", "ok") for one the draft merely mentioned and
 * dropped it (R-S5); a bare `endsWith` would do the same for "I said ok" +
 * "ok", so the join is part of the test.
 */
function draftEndsWithDictation(currentText: string, text: string): boolean {
  const cur = currentText.trimEnd();
  const words = text.trim();
  return cur === words || cur.endsWith(`\n\n${words}`);
}

/**
 * Run a send or a save-for-later of the composer so a transcript that lands
 * meanwhile is not wiped by its clear (R-M2). The WHOLE flow is registered
 * under the task id and the composer's element from its first line: the
 * send's own request, the `setInput("")` after it and the draft DELETE it
 * starts (pushed onto `clears`, awaited here, never earlier than the send
 * itself). `deliver()` holds the words until it settles, then places them in
 * the emptied box, or behind the task's draft when the panel left the task. A
 * failed send settles too (its handler catches), so the words join the text
 * that is still there. Nothing is delayed: `run` starts at once and the
 * caller gets its result as soon as the DELETE has answered.
 */
export function trackComposerSubmit(
  taskId: string,
  composer: Element | null,
  run: (clears: Promise<unknown>[]) => Promise<void>,
): Promise<void> {
  return trackSubmit([taskId, composer], async () => {
    const clears: Promise<unknown>[] = [];
    try {
      await run(clears);
    } finally {
      await Promise.allSettled(clears);
    }
  });
}

export type AutosaveVerdict = "seeding" | "unchanged" | "edited";

/**
 * What one pass of the composer's autosave effect sees. The effect runs in
 * the same commit as the seed effect of a task switch, when `next` is still
 * the OUTGOING task's text and `lastSaved` is already the new task's baseline:
 * judging that as an edit flipped an untouched composer to "edited", so a
 * dictated transcript the server had appended to the new task's draft was
 * overwritten by the local copy (R-S5). A pass for a task the effect has not
 * seen yet is a `seeding` pass: it judges nothing.
 */
export function autosaveVerdict(args: {
  /** The task the previous pass ran for, or null before the first pass. */
  passTaskId: string | null;
  taskId: string;
  next: TaskDraft | null;
  lastSaved: TaskDraft | null;
}): AutosaveVerdict {
  if (args.passTaskId !== args.taskId) return "seeding";
  return draftsEqual(args.next, args.lastSaved) ? "unchanged" : "edited";
}

/**
 * May a finished draft write move the panel's baseline? Only when it is for
 * the task on screen and no newer write superseded it. The generation counter
 * is shared by every task, so the outgoing task's flush, answering after a
 * switch, used to overwrite the new task's baseline with the old task's draft
 * (R-S5).
 */
export function draftWriteStillCurrent(args: {
  writeTaskId: string;
  currentTaskId: string;
  gen: number;
  currentGen: number;
}): boolean {
  return args.writeTaskId === args.currentTaskId && args.gen === args.currentGen;
}

/** The refs the composer's draft baseline lives in (RunPanel's own refs; plain `{ current }` objects in a test). */
export interface DraftBaselineRefs {
  taskId: { current: string };
  seededTaskId: { current: string | null };
  lastSaved: { current: TaskDraft | null };
  input: { current: string };
  sendRefs: { current: TaskReference[] };
  /** `TaskDraft.replies` waiting above the box. */
  replies: { current: QuotedReply[] };
  /** `TaskDraft.inserted` of the composer's text. */
  inserted: { current: boolean };
  /** The write generation `writeDraft` stamps its writes with. */
  gen: { current: number };
  pristine: { current: boolean };
}

/**
 * The refs half of the seed effect: flush the OUTGOING task's unsaved draft, then make `nextTaskId` the task on screen
 * with `seeded` as its baseline. The component's state setters (`setInput`, `setSendRefs`, `setSendReplies`) stay in the effect.
 *
 * The write generation is bumped AFTER the flush (R2-S10): the counter is shared by every task and a write only moves
 * the baseline while its generation is still the newest. Switching A -> B -> A while A's save was in flight left that
 * save the newest, and it passed the "is this the task on screen" test again on the way back, so its answer moved the
 * baseline of the reseeded composer to the text the composer no longer shows. The next autosave pass read the empty
 * composer against that baseline as an edit and deleted the draft. A reseed is a new baseline: every write issued
 * before it, the flush included, is stale.
 */
export function reseedDraftBaseline(args: {
  nextTaskId: string;
  seeded: TaskDraft | null;
  refs: DraftBaselineRefs;
  writeDraft: (taskId: string, draft: TaskDraft | null) => void;
  cancelTimer: () => void;
}): void {
  const { refs, nextTaskId, seeded } = args;
  const prevTaskId = refs.taskId.current;
  if (refs.seededTaskId.current !== null && refs.seededTaskId.current !== nextTaskId) {
    const pending = normalizeDraft(refs.input.current, refs.sendRefs.current, refs.inserted.current, refs.replies.current);
    if (!draftsEqual(pending, refs.lastSaved.current)) {
      args.writeDraft(prevTaskId, pending);
    }
  }
  args.cancelTimer();
  refs.gen.current++;
  refs.taskId.current = nextTaskId;
  refs.input.current = seeded?.text ?? "";
  refs.sendRefs.current = seeded?.references ?? [];
  refs.replies.current = seeded?.replies ?? [];
  refs.inserted.current = seeded?.inserted === true;
  refs.lastSaved.current = seeded;
  refs.seededTaskId.current = nextTaskId;
  refs.pristine.current = true;
}

/**
 * A worktree branch is `agetor/<short-id>-<slug>`: only the slug words are
 * worth priming the speech model with. Any other branch name passes through.
 */
export function worktreeBranchSlug(branch: string | null | undefined): string | null | undefined {
  if (!branch) return branch;
  return /^agetor\/[0-9a-f]{4,}-(.+)$/i.exec(branch)?.[1] ?? branch;
}

/**
 * The names the speech model is primed with for this task: its repository
 * folder, branches and attached files. The composer adds the scope's own
 * repository and branch and the `@` tokens in the text on top of these.
 */
export function runPanelProjectWords(
  task: Pick<Task, "workdir" | "branch" | "baseBranch">,
  refs: readonly TaskReference[],
): string[] {
  return dictationProjectWords([
    projectNameOf(task.workdir),
    worktreeBranchSlug(task.branch),
    task.baseBranch,
    ...refs.map((ref) => projectNameOf(ref.path)),
  ]);
}

/**
 * Inner content of the slide-over. Split out so the wrapper can manage mount /
 * animation state without re-running effects every animation tick.
 */
function RunPanelBody({
  task,
  stickyUserMessages,
  agents,
  harnesses,
  stacks,
  limitStates,
  onOpenSettingsHarnesses,
  onRunTask,
  profiles,
  onOpenSettingsAgents,
  agentModels,
  harnessModels,
  onRefreshModels,
  homeDir,
  onTaskFieldsChanged,
  open,
  openRef,
  onClose,
  onShowDiff,
  onArchive,
  onUnarchive,
  onOpenPullRequest,
  onViewPullRequest,
  onViewIssue,
  onOpenPipeline,
  chat = null,
}: {
  task: Task;
  stickyUserMessages: boolean;
  agents: AgentStatus[];
  harnesses: Harness[];
  stacks: HarnessStack[];
  limitStates: HarnessLimitState[];
  onOpenSettingsHarnesses?: () => void;
  onRunTask?: (task: Task) => void | Promise<void>;
  profiles: AgentProfile[] | null;
  onOpenSettingsAgents: (profileId?: string) => void;
  agentModels: AgentModelMap;
  harnessModels: Record<string, { id: string; label?: string }[]>;
  onRefreshModels: (harnessId?: string) => Promise<void>;
  homeDir: string;
  onTaskFieldsChanged?: (taskId: string, partial: Partial<Task>) => void;
  /** Whether the panel is in its "open" (not mid-close-animation, not
   *  pre-mount) state — mirrors `RunPanel`'s own `open` state. Gates the
   *  Cmd/Ctrl+F listener below so it doesn't hijack the shortcut while the
   *  panel is animating out or not actually visible. */
  open: boolean;
  /** Synchronously-written mirror of `open` — see its doc comment in
   *  `RunPanel`. Checked inside the Cmd/Ctrl+F handler itself (not just the
   *  attaching effect) so the listener stays inert through the close-edge
   *  window where `open` hasn't re-rendered yet but the board's own
   *  `selectedIdRef` is already null. */
  openRef: React.RefObject<boolean>;
  onClose: () => void;
  onShowDiff: (task: Task, repo?: string | null) => void;
  onArchive: (t: Task) => void;
  onUnarchive: (t: Task) => void;
  onOpenPullRequest: (prefill: GitHubPullPrefill) => void;
  onViewPullRequest: (input: { projectPath: string; prUrl: string }) => void;
  onViewIssue: (input: { projectPath: string; issueUrl: string }) => void;
  /** Opens the pipeline run view — see `Props.onOpenPipeline`'s doc comment
   *  on the outer `RunPanel` component. Always a function by the time it
   *  reaches here (defaulted at the `RunPanel` call site). */
  onOpenPipeline: (parentTaskId: string) => void;
  /** Set when this is the chat of a v2 project (`ProjectChat` below) and
   *  `task` its orchestrator: the conversation and the send box alone, with
   *  the harness, model and effort above them. */
  chat?: ProjectChatMode | null;
}) {
  const archived = task.archivedAt != null;
  const inChat = chat !== null;
  const kind = harnessKindOf(task.agent, harnesses);
  const extensions = claudeExtensionsOf(task, harnesses);
  const claudeTask = extensions === "yes";
  // Opens the manager. The window gives the focus back to what had it, so that must still be there then: the header's button
  // always is, unlike a notice or a saved message that the visit used up.
  const managerButtonRef = useRef<HTMLButtonElement>(null);
  const openManager = (to: Partial<ManagerSlashTarget> = {}, returnTo: HTMLElement | null = managerButtonRef.current) => {
    // Not out of a question that was asked while the command was looked up: the manager opens beneath it.
    if (returnTo && hasDialogKeyboard(returnTo)) returnTo.focus({ preventScroll: true });
    openClaudeExt({ scope: { task: task.id }, ...to });
  };
  /** The task id this render's async handlers should be writing state for.
   *  RunPanelBody is NOT remounted on task switch (see `RunPanel`'s call
   *  site in App.tsx), so an async handler (`send`, `saveForLater`,
   *  `rebuildFromJsonl`, the backlog CRUD helpers, …) that captured task A's
   *  id before an `await` must not write its post-await result into state
   *  once the panel has moved on to task B. Written synchronously at the top
   *  of the `[task.id]` reset effect below — a ref, not state, so the write
   *  is visible to an already-in-flight async closure the instant the reset
   *  effect runs, with no render latency. Handlers capture `task.id` into a
   *  local (e.g. `sentTaskId`) before their first `await`, then compare it
   *  against `currentTaskIdRef.current` after every `await` before writing
   *  shared per-task state. */
  const currentTaskIdRef = useRef(task.id);
  // Whether the panel is open: closing it takes this body away and leaves `currentTaskIdRef` as it was.
  const mountedRef = useRef(false);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  // Agent-profile header chip: `resolveTaskProfileDisplay` gives the
  // deleted flag + summary (live profile until the task's first run — plan
  // D2 — else the frozen snapshot); `agentProfileForCard` resolves the
  // richer object `AgentProfileCard` itself renders from (model/effort/
  // mode/instructions/skills), same live-or-snapshot preference.
  const agentProfileDisplay = resolveTaskProfileDisplay(task, profiles, harnesses);
  const agentProfileForCard: AgentProfile | AgentProfileSnapshot | null =
    (task.agentProfileId ? (profiles?.find((p) => p.id === task.agentProfileId) ?? null) : null)
    ?? task.agentProfile
    ?? null;
  const [runs, setRuns] = useState<Run[]>([]);
  /** Structured event stream — one entry per claude JSONL block or per
   *  codex stdout/stderr chunk. The renderer dispatches on `stream` to
   *  pick a component (assistant text, thinking, tool call, tool result,
   *  status divider, error). Events from EVERY run of the task are
   *  merged here so the user sees one unified scrollback. Each event is
   *  tagged with a client-assigned `id` (see `StreamEvent`) as it's
   *  accepted, in arrival order. */
  const [events, setEvents] = useState<StreamEvent[]>([]);
  /** When the user clicks "Rebuild from session JSONL" (or the auto-
   *  rebuild fires after a run finishes), we patch the latest claude
   *  session's events with the freshly-parsed on-disk version.
   *  `sessionId` is the `claudeSessionId` the rebuild covers — used at
   *  render time to splice the rebuilt events into the unified stream
   *  in place of the live ones for runs that share that session id.
   *  `maxLiveEventIdAtSnapshot` is the highest `StreamEvent.id` observed
   *  at capture time — the SSE delivery path (below) uses it, together
   *  with `rebuiltRunIds`, to detect a genuinely NEW live event landing
   *  for a masked run and clear the snapshot so live events render again
   *  (see `rebuilt-mask.ts`). Null means "use the live streamed events
   *  as normal". */
  const [rebuilt, setRebuilt] = useState<
    { sessionId: string; events: RunEvent[]; maxLiveEventIdAtSnapshot: number; throughDbId: number | null } | null
  >(null);
  /** The snapshot's mask as the SSE batch flush reads it (see the effect
   *  next to `rebuiltRunIds`). `owner` is the `rebuilt` value it was made for. */
  const rebuiltMaskRef = useRef<
    { maxLiveEventIdAtSnapshot: number; throughDbId: number | null; runIds: Set<string>; owner: object } | null
  >(null);
  /** Drop the snapshot, and its mask with it, at once. */
  const clearRebuilt = () => {
    rebuiltMaskRef.current = null;
    setRebuilt(null);
  };
  const [rebuildBusy, setRebuildBusy] = useState(false);
  const [rebuildNote, setRebuildNote] = useState<string | null>(null);
  /** Bumped when a snapshot reset replaces the whole stream window (see the
   *  `replay_meta` handler in the subscription effect). It is the auto-rebuild
   *  effect's one extra dependency: the reset drops `rebuilt`, and the JSONL
   *  splice for the current latest run has to be recomputed against the fresh
   *  window exactly as on first open. Never needs resetting on task switch —
   *  only changes ever trigger the effect, and a task switch re-runs it anyway
   *  via `latestRun`. */
  const [rebuildEpoch, setRebuildEpoch] = useState(0);
  /** True after a reconnect had to fall back to a fresh window because the
   *  gap was too large to replay (a snapshot `replay_meta`); renders the
   *  muted `TASK_STREAM_GAP_NOTICE` line under "Load earlier messages". */
  const [streamGapNotice, setStreamGapNotice] = useState(false);
  const [interactions, setInteractions] = useState<PendingInteraction[]>([]);
  /** Ids the live stream or the card itself already resolved. The bootstrap
   *  fetch below may have started before that, and must not put them back. */
  const resolvedInteractionIdsRef = useRef(new Set<string>());
  /** Background/sub agents this task's main agent has spawned. Seeded from the
   *  snapshot endpoint on open + kept live by `stream: "subagent"` SSE deltas
   *  and a 2s poll backstop. Drives the read-only tab strip. */
  const [subagentList, setSubagentList] = useState<Subagent[]>([]);
  /** Which stream the log is showing: "main" (the task's own agent) or a
   *  subagent id. Background-agent streams are READ-ONLY — the composer is
   *  hidden while one is active. */
  const [activeStream, setActiveStream] = useState<string>("main");
  /** The stream shown is a project's orchestrator, without its tool calls. */
  const hidesToolCalls = leadToolCalls.use() === "hidden" && inChat && activeStream === "main";
  /** Formatted handoff cards render (and search indexes handoff field values
   *  instead of the raw JSON — `docs/plans/formatted-handoff.md` D10) only on
   *  a pipeline step task's Main stream (not a helper's: its handoff has no
   *  next step and no history record), on a harness whose assistant events
   *  carry whole messages (K2: gemini delta streams stay raw).
   *  Derived from primitives up here so the search memo below can read it;
   *  the full `handoffView` context value is built further down, next to the
   *  roots and the parent's run it also needs. */
  const handoffCardsOn = handoffCardsEnabled({
    isStepTask: task.pipelineParentId != null && task.helperOfTaskId == null,
    kind,
    mainStream: activeStream === "main",
  });
  /** In-panel search over whichever stream is currently displayed (see
   *  lib/event-search.ts). Read-only and deliberately NOT gated on
   *  `activeStream === "main"` or archival state — it works identically on a
   *  subagent tab or an archived task's frozen log. */
  const [searchOpen, setSearchOpen] = useState(false);
  // The panel's tab (Conversation, Changes, Terminal, Runs, Details) and the
  // transcript's "Jump to latest" button. Both per task: reset lines in the
  // `[task.id]` effect. The tab is also tagged with its task, so the first
  // render after a switch is already on Conversation: a Changes tab left
  // open must not mount (and read the diff) for the next task ahead of its
  // event stream.
  const panelTabTaskRef = useRef(task.id);
  panelTabTaskRef.current = task.id;
  const [panelTabState, setPanelTabState] = useState<{ taskId: string; tab: TaskPanelTab }>({ taskId: task.id, tab: "conversation" });
  // Read for the tab to be there at all: only a project with end-to-end tests has it.
  const testsOwner = { kind: "task", id: task.pipelineParentId ?? task.id } as const;
  const tests = useTaskTests(chat || task.archivedAt != null || (task.isolation === "worktree" && !task.worktreePath) ? null : testsOwner.id, open);
  const askedTab: TaskPanelTab = panelTabState.taskId === task.id ? panelTabState.tab : "conversation";
  const panelTab: TaskPanelTab = askedTab === "tests" && !tests ? "conversation" : askedTab;
  const setPanelTab = useCallback((tab: TaskPanelTab) => {
    setPanelTabState({ taskId: panelTabTaskRef.current, tab });
  }, []);
  const [showJumpLatest, setShowJumpLatest] = useState(false);
  // Run pressed in the header: tagged with the task id it was pressed for,
  // so a task switch mid-start leaves no other task's button disabled.
  const [startingFor, setStartingFor] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  /** The live query, for the imperative highlight effect's `EXPAND_EVENT`
   *  detail (the handoff card's "in handoff" hint reads it) — a ref so the
   *  effect doesn't re-run, and re-scroll, on every keystroke. */
  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;
  /** The selected match, as an index into `displayedEvents` — NOT a
   *  `StreamEvent.id`. A JSONL-rebuilt event has no client-assigned id at
   *  all (see `StreamEvent`'s doc comment above), so `findMatchingEventIds`
   *  (lib/event-search.ts) uses each event's position in `displayedEvents`
   *  as its id, scoped to whatever's currently displayed. `null` means no
   *  match is selected. */
  const [activeMatchId, setActiveMatchId] = useState<number | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const logRef = useRef<HTMLDivElement>(null);
  // Wraps the log's conditional content (empty states + the event list) so a
  // ResizeObserver can watch content height growth independent of the scroll
  // container's own box — see the pin-to-bottom effects below.
  const logContentRef = useRef<HTMLDivElement>(null);
  // The DOM element currently carrying the search-match highlight classes
  // (imperatively toggled, not driven by a React prop/memo dep — see the
  // effect below). `null` when nothing is highlighted.
  const highlightedElRef = useRef<HTMLElement | null>(null);
  // Set by explicit match navigation (Enter / Shift+Enter / the ↑↓ nav
  // buttons — see `stepSearch`) and consumed by the highlight effect below.
  // Typing re-resolves the active match on every keystroke too (the resolve
  // effect above), which would otherwise dispatch `EXPAND_EVENT` on every
  // character typed and leave a trail of force-expanded cards behind as the
  // query narrows — gating the dispatch on "the user actually asked to jump"
  // keeps auto-expand tied to intentional navigation only.
  const jumpIntentRef = useRef(false);
  // Bumped by every explicit jump (`stepSearch`) and listed in the highlight
  // effect's deps, so a jump that resolves to the SAME match — the only match,
  // or a wrap back onto the current one — still re-runs that effect (re-centre
  // + `EXPAND_EVENT`). Without it a 1/1 match never expanded its collapsed
  // block, and the unconsumed `jumpIntentRef` leaked into the next keystroke.
  const [jumpSeq, setJumpSeq] = useState(0);
  // Tracks whether the log was scrolled near the bottom at the last user
  // interaction. Auto-scroll-to-bottom on new events only fires when this is
  // true, so a user who scrolls up to read history isn't yanked back down on
  // every streamed chunk.
  const nearBottomRef = useRef(true);
  /** Where the last pin or scroll event left the view (`nextFollowTop`). A scroll
   *  event only ends the auto-scroll when the view moved up from here (`followsBottom`). */
  const followTopRef = useRef(0);
  /** Keeps the card that is being answered in place (`lib/card-hold.ts`). */
  const [cardHold] = useState(() => createCardHold(() => logRef.current));
  /** The log followed its newest message until a held card stopped it, and goes on once that card is gone. */
  const followAfterCardRef = useRef(false);
  useEffect(() => watchCardHold(cardHold), [cardHold]);
  // Timestamp (performance.now()) until which the ResizeObserver pin effect
  // below must not force-scroll. Armed on every pointerdown inside the log
  // (capture phase, see `onPointerDownCapture` on the scroll container) so a
  // user expanding/collapsing an `ExpandableBlock`, a `UserMessageBlock`, or
  // any other in-log toggle isn't yanked back to the bottom mid-interaction.
  // Every user-initiated content-size change starts with a pointerdown
  // inside the log; async growth (replay-buffer flushes, markdown settling,
  // a tab strip mounting) never does — so this single timestamp is enough
  // to distinguish the two without threading a suppression ref through every
  // collapsible in the tree. A pin skipped because unrelated async content
  // happened to land inside the window is recovered on the next growth event
  // or by the pre-paint layout-effect pin (path 1 below).
  const pinSuppressUntilRef = useRef(0);
  // Monotonic id source for `StreamEvent.id`, incremented once per event as
  // it's accepted into the unified stream (see the SSE subscription effect
  // below). Assigning synchronously at push time — rather than deriving from
  // `events.length` inside a render — means it's always current even while a
  // batch is buffered and hasn't flushed into React state yet, which is what
  // the rebuild-snapshot-invalidation check needs to be race-free. Reset to
  // 0 on task switch alongside the rest of the stream state.
  const nextEventIdRef = useRef(0);
  // Descending id source for events PREPENDED via "Load earlier" (see
  // `loadEarlierEvents`). Always negative and always decreasing, so a
  // page-fetched historical event's client `id` sorts before every live/replay
  // `StreamEvent.id` (which start at 0 and only increase) — this keeps it
  // outside `rebuilt-mask.ts`'s "genuinely newer than the snapshot" check
  // without needing any special-casing there. Reset to -1 on task switch.
  const prevEventIdRef = useRef(-1);
  // Mirrors `events` synchronously (state updates land a render later) so the
  // SSE batch-flush callback and `loadEarlierEvents` can read/trim the
  // "current" array without relying on React's functional-setState form —
  // doing the window-cap trim (see EVENTS_WINDOW_MAX below) inside a
  // setState updater would run twice under StrictMode's dev double-invoke.
  const eventsRef = useRef<StreamEvent[]>([]);
  /** Every real `run_events.id` (`StreamEvent.dbId`) currently represented in
   *  `eventsRef.current`, whether it arrived via SSE replay, a live push, or
   *  a "Load earlier" page fetch. Populated as events are accepted (see the
   *  SSE subscription effect and `loadEarlierEvents` below); reset on task
   *  switch. Lets `loadEarlierEvents` defensively drop rows it's already
   *  holding — e.g. after an SSE reconnect moves `earliestId` backward (see
   *  the `replay_meta` handler below) a subsequent page fetch can legitimately
   *  overlap the tail of what a previous page fetch (or the live window)
   *  already loaded. */
  const loadedDbIdsRef = useRef<Set<number>>(new Set());
  /** DB id of the earliest event currently anchoring the "Load earlier"
   *  cursor, or null when unknown (hides the button — see `StreamEvent.dbId`
   *  and the window-trim comment in the SSE effect below). Seeded from the
   *  SSE `replay_meta` frame on (re)connect; advanced by each successful
   *  "Load earlier" page fetch; recomputed (possibly to null) when live
   *  growth trims the window's front past a known anchor. */
  const [earliestId, setEarliestId] = useState<number | null>(null);
  /** Whether older history exists before `earliestId` — gates the "Load
   *  earlier" button together with `earliestId !== null`. */
  const [hasMoreEarlier, setHasMoreEarlier] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  /** Generation of the transcript window "Load earlier" pages extend.
   *  Bumped whenever the window is thrown away and rebuilt — a task switch
   *  (the reset effect below) and a `snapshotRequired` reconnect (the SSE
   *  `replay_meta` handler), which keeps the same task id — and whenever the
   *  live window's front is trimmed. A page fetched
   *  under an older generation must never be applied: its rows sit before
   *  the OLD window's front, so prepending them onto the fresh window (and
   *  taking its `earliestId`) would leave a hole paging can never fill.
   *  Every bump also clears `loadingEarlier`, which is what lets the
   *  `finally` below key the busy-flag reset on the generation without
   *  ever stranding it. */
  const historyGenRef = useRef(0);
  /** True once the FIRST `listRuns` response for the CURRENT task has
   *  landed (see the runs-poll effect below, which sets this — guarded by
   *  that effect's own `cancelled` flag, so a late response for a task the
   *  user has already switched away from can never flip it). Drives the
   *  transcript's loading skeleton: `runs.length === 0` and
   *  `displayedEvents.length === 0` both read as "nothing here" whether the
   *  task genuinely has no runs yet or its runs just haven't loaded — this
   *  flag is what tells those two states apart so a freshly opened task
   *  shows "Loading messages…" instead of a premature "no runs yet". */
  const [runsLoaded, setRunsLoaded] = useState(false);
  // ── Stream-first gating for non-essential fetches ─────────────────────────
  // Git status and PR-mergeability (below, each declared later in this
  // component) must not fire in the same burst as a task switch — they'd
  // otherwise compete with the SSE subscription for the webview's shared
  // per-host connection budget. Both wait on this gate instead: ready the
  // instant the SSE subscription effect's `replay_meta` frame arrives for
  // THIS task, or after STREAM_READY_FALLBACK_MS, whichever comes first
  // (both signals are owned by the SSE subscription effect below). Refs,
  // not state: `markStreamReady`/`awaitStreamReady` are called from inside
  // async closures set up by effects declared later in the component, and a
  // ref mutation is visible to those closures the instant it happens — no
  // render latency — which matters because the reset effect right below and
  // the SSE effect that marks readiness both fire within the same
  // task-switch commit; a state-based gate could still be read stale by an
  // effect that re-runs in that same commit before the state update lands.
  //
  // The gate is keyed by TASK ID, not a bare boolean: `streamReadyForRef`
  // holds the id of the task whose stream is ready (or null), and every
  // waiter records which task it is waiting for. This matters for children
  // keyed on `task.id` (`TerminalsSection`): React runs a child's mount
  // effect BEFORE the parent's effects in the same commit, so on a switch
  // the new task's section mounts and asks the gate before the reset effect
  // below has cleared it — a bare boolean would still read the PREVIOUS
  // task's `true` and let the terminal list fetch into the switch burst.
  const streamReadyForRef = useRef<string | null>(null);
  const streamReadyWaitersRef = useRef<Array<{ taskId: string; resolve: () => void }>>([]);
  const markStreamReady = () => {
    const forTaskId = currentTaskIdRef.current;
    if (streamReadyForRef.current === forTaskId) return;
    streamReadyForRef.current = forTaskId;
    const waiters = streamReadyWaitersRef.current;
    streamReadyWaitersRef.current = waiters.filter((w) => w.taskId !== forTaskId);
    for (const w of waiters) if (w.taskId === forTaskId) w.resolve();
  };
  /** Resolves once the stream is ready for `forTaskId` (default: the task
   *  currently mounted in this body). Callers keyed per task (children that
   *  remount on switch) MUST pass their own `task.id` — see the note above. */
  const awaitStreamReady = (forTaskId: string = currentTaskIdRef.current): Promise<void> => {
    if (streamReadyForRef.current === forTaskId) return Promise.resolve();
    return new Promise<void>((resolve) => { streamReadyWaitersRef.current.push({ taskId: forTaskId, resolve }); });
  };

  // Reset on task switch (no remount because we no longer key on task.id —
  // see `RunPanelBody`'s call site in `App.tsx`). Re-arm the auto-scroll
  // heuristic so opening a different task pins the viewport to the most
  // recent message instead of inheriting the previous task's scrolled-up
  // position. This effect resets every piece of state in `RunPanelBody`
  // that isn't itself keyed by task id or re-seeded from `task` via its own
  // `useEffect` (`backlogItems`/`plans` above do that already) — the goal is
  // that nothing task A produced (an in-flight send, a busy flag, cached
  // git/PR status) is visible while task B's panel is still catching up.
  useEffect(() => {
    currentTaskIdRef.current = task.id;
    setEvents([]);
    eventsRef.current = [];
    prevEventIdRef.current = -1;
    loadedDbIdsRef.current = new Set();
    setEarliestId(null);
    setHasMoreEarlier(false);
    historyGenRef.current++;
    setLoadingEarlier(false);
    clearRebuilt();
    setRebuildNote(null);
    setStreamGapNotice(false);
    setInteractions([]);
    resolvedInteractionIdsRef.current = new Set();
    setSubagentList([]);
    setActiveStream("main");
    setSearchOpen(false);
    setSearchQuery("");
    setActiveMatchId(null);
    nearBottomRef.current = true;
    followTopRef.current = 0;
    cardHold.release();
    followAfterCardRef.current = false;
    setRuns([]);
    setRunsLoaded(false);
    // Resolve any waiters a still-tearing-down previous task's git-status/
    // PR-mergeability effects left pending — each one's own `cancelled` flag
    // (captured in its effect's cleanup) makes the resume a no-op, so this
    // just prevents the promise from dangling forever unresolved.
    // Only waiters for OTHER tasks are stale here: a waiter the incoming
    // task's own keyed child already registered (its mount effect ran before
    // this parent effect) must stay queued until this task's stream is ready.
    const staleWaiters = streamReadyWaitersRef.current.filter((w) => w.taskId !== task.id);
    streamReadyWaitersRef.current = streamReadyWaitersRef.current.filter((w) => w.taskId === task.id);
    for (const w of staleWaiters) w.resolve();
    streamReadyForRef.current = null;
    // Reset the pipeline-strip display state (the fetch/cache effect near
    // `pipelineStripCacheRef` re-derives it, from the cache when possible,
    // for whichever task this switch landed on). The cache itself (the ref)
    // deliberately survives this reset — see that effect's doc comment.
    setPipelineStrip(null);
    // The parent pipeline run the formatted handoff surfaces read (K7) is
    // per-task too: a switch to another step (or a non-step task) must never
    // show the previous parent's run until its own fetch lands.
    setStepPipelineRun(null);
    // Old task's PR mergeability (and "Resolve Conflicts" send confirmation)
    // must not survive into the new task: RunPanelBody isn't remounted on
    // task switch, so without this a stale `prStatus` from task A could sit
    // around and let the button send task A's PR prompt into task B's agent
    // before the `[task.id, task.prUrl]` fetch effect below resolves. These
    // setters/refs are declared further down this component (with the rest
    // of the PR-status state) — safe to reference here since this closure
    // only runs after the full component body (and their declarations) has
    // executed at least once.
    setPrStatus(null);
    setPrStatusError(null);
    setPrStatusLoading(false);
    // Invalidate any in-flight `fetchPrStatus` (including a pending self-heal
    // retry) task A's effects left running — without this, a slow response
    // that lands after the switch would pass its own `requestId !==
    // prStatusSeqRef.current` staleness check (it captured the pre-bump
    // value) and write task A's mergeability into task B's `prStatus`.
    prStatusSeqRef.current++;
    setResolveConflictsSentKey(null);
    setResolvingConflicts(false);
    setSending(false);
    setSendHint(null);
    setBacklogBusy(false);
    // The server names read for the task before are not this task's. A slash command still routed for a task is kept by its id
    // (`routingSlashRef`): it holds that task's box, when it is shown again too, and no other.
    setKnownServers(null);
    setRebuildBusy(false);
    // fx-only busy flags (Resume / Cancel auto-resume buttons) — same per-task
    // scope as `sending`: a click on task A must not leave B's button disabled.
    setResumeBusy(false);
    setCancelAutoBusy(false);
    setGitStatus(null);
    setImportRetryBusy(false);
    setImportRetryError(null);
    setImportRetryOk(false);
    setImportedBranchBusy(false);
    setImportedBranchError(null);
    // Per-repository UI state (issue #291): the tab selection belongs to the
    // old task and must not leak into the new panel (the repo list is
    // re-derived from the next task's row, but the tab is local state). The
    // "Create all PRs" in-flight flag needs no reset: it is read from a
    // module-level registry keyed by task id (`isPrBatchRunning`), so a
    // switch away and back still shows the walk that is running for it.
    setRepoTab(null);
    // Every task opens on its conversation, scrolled to the latest message.
    setPanelTab("conversation");
    setShowJumpLatest(false);
    // The Create-PRs dialog, the single chip's planning flag and the header PR
    // menu belong to the task they were opened for.
    setCreatePrsOpen(false);
    setChipBusy(false);
    setPrMenu(null);
    // The next task's overview of its Claude extensions is read once its own
    // stream is ready.
    setExtTaskId(null);
    // `editingId` (the backlog tray's inline-editor state) lives inside the
    // `BacklogTray` child component, not here — it's reset by keying that
    // component on `task.id` at its call site below instead (a fresh mount
    // per task), which is simpler than plumbing a reset callback down.
    if (prStatusRetryTimerRef.current) clearTimeout(prStatusRetryTimerRef.current);
    prStatusRetryTimerRef.current = null;
    if (resolveConflictsSentTimerRef.current) clearTimeout(resolveConflictsSentTimerRef.current);
    resolveConflictsSentTimerRef.current = null;
  }, [task.id]);

  // Claude's MCP servers, plugins and skills: the header button's count and
  // the notice, from the manager's store (its events come over the app stream,
  // so this opens none). The first read waits for this task's stream like the
  // other fetches of a switch; an archived task runs nothing that could need
  // the user.
  const [extTaskId, setExtTaskId] = useState<string | null>(null);
  useEffect(() => {
    if (!claudeTask || archived) return;
    let cancelled = false;
    void awaitStreamReady(task.id).then(() => {
      if (!cancelled) setExtTaskId(task.id);
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `awaitStreamReady` is a new function every render and reads refs only.
  }, [task.id, claudeTask, archived]);
  const extOverview = useClaudeExtOverview(claudeTask && !archived && extTaskId === task.id ? task.id : null);
  const extSigns = managerSigns(extOverview);
  const extBadge = extSigns.badge;

  // Latest run for this task — drives the send button, indicator, and
  // JSONL rebuild target. Newest first in `runs`.
  const latestRun = runs[0] ?? null;
  // Read when a rebuild answers, after the effect or handler that asked closed over `runs`.
  const runsRef = useRef(runs);
  runsRef.current = runs;

  /** Install a rebuild's events as the snapshot, unless output it may not
   *  cover was already received (`arrivedPastRebuildBoundary`). `boundary` is
   *  the last event id received when the rebuild was asked for; `throughDbId`
   *  the route's `throughEventId`, which covers the saved rows of a replay
   *  still arriving (`rebuilt-mask.ts`). */
  const installRebuild = (sessionId: string, rebuiltEvents: RunEvent[], boundary: number, throughDbId: number | undefined): boolean => {
    const maskedRuns = runsRef.current.filter((r) => r.claudeSessionId === sessionId);
    const masked = new Set(maskedRuns.map((r) => r.id));
    // A running run can save a row (its user echo) before its line reaches the
    // transcript, so `throughDbId` covers only a session with no run in flight
    // (the auto-rebuild's case); a manual rebuild mid-run keeps the arrival rule.
    const settled = maskedRuns.every((r) => r.status !== "running");
    const snapshot = {
      maxLiveEventIdAtSnapshot: boundary,
      throughDbId: settled && typeof throughDbId === "number" ? throughDbId : null,
    };
    if (arrivedPastRebuildBoundary(snapshot, eventsRef.current, masked)) return false;
    const next = { sessionId, events: rebuiltEvents, ...snapshot };
    setRebuilt(next);
    // Published now, not by an effect: a batch flushed before an effect runs
    // must already clear this snapshot for a newer event.
    rebuiltMaskRef.current = { ...snapshot, runIds: masked, owner: next };
    return true;
  };

  const rebuildFromJsonl = async () => {
    if (!latestRun || !latestRun.claudeSessionId || rebuildBusy) return;
    // Captured before the first await — see `currentTaskIdRef`'s doc comment.
    const sentTaskId = task.id;
    setRebuildBusy(true);
    setRebuildNote(null);
    const sessionId = latestRun.claudeSessionId;
    // The coverage boundary: everything received before the request is in the transcript the core reads.
    const boundary = nextEventIdRef.current - 1;
    try {
      const res = await api.rebuildRunEvents(latestRun.id);
      if (currentTaskIdRef.current !== sentTaskId) return;
      if (res.events.length === 0) {
        setRebuildNote(res.reason ?? "no events found in JSONL");
        return;
      }
      if (!installRebuild(sessionId, res.events, boundary, res.throughEventId)) {
        setRebuildNote("New output arrived during the rebuild, so the live stream is shown. Rebuild again once it is quiet.");
        return;
      }
      // The route byte-budgets the snapshot (newest events first); when it
      // had to cut older ones it says so, and "Load earlier" pages the rest
      // — same handling as the auto-rebuild effect below.
      if (res.hasMore) setHasMoreEarlier(true);
      setRebuildNote(
        res.hasMore
          ? `Loaded the most recent ${res.events.length} events from session JSONL — older history is available via "Load earlier messages".`
          : `Loaded ${res.events.length} events from session JSONL.`,
      );
    } catch (e) {
      if (currentTaskIdRef.current !== sentTaskId) return;
      setRebuildNote(`rebuild failed: ${(e as Error).message}`);
    } finally {
      if (currentTaskIdRef.current === sentTaskId) setRebuildBusy(false);
    }
  };

  // One unified task-level stream: every event from every run, merged in
  // chronological order. Replaces the old per-run subscription so the
  // panel shows the whole conversation as a single scrollback.
  //
  // Declared BEFORE listPendingInteractions/listRuns/listSubagents (below)
  // and every other one-shot fetch in this component — deliberately.
  // Passive effects commit in declaration order, so on a task switch this
  // effect's `api.subscribeTask` call (which opens the event-stream fetch) fires
  // before any of those `fetch()` calls are issued. The webview has a
  // small, shared per-host connection budget (WKWebView observed at 6 at
  // rest), and a switch used to fire ~8 one-shot requests ahead of the new
  // task's own event stream — starving it behind whatever else was still
  // in flight (e.g. another task's slow session restore). This effect also
  // owns the `markStreamReady`/`awaitStreamReady` gate (declared above,
  // near `runsLoaded`) that the git-status and PR-mergeability effects
  // further below wait on before firing their own requests — see the
  // `readyTimer` and the `meta` callback's `markStreamReady()` call below.
  useEffect(() => {
    setEvents([]);
    nextEventIdRef.current = 0;
    // Fallback half of the stream-ready gate (see the comment above): if
    // `replay_meta` (below) hasn't arrived within STREAM_READY_FALLBACK_MS,
    // let the deferred fetches go anyway rather than waiting on a stream
    // that may never connect (task deleted mid-switch, backend down).
    const readyTimer = setTimeout(markStreamReady, STREAM_READY_FALLBACK_MS);
    // Collapse the dual-emit duplicates the server stream carries (live echo +
    // JSONL twin per user message). The deduper keeps `user` keys in a
    // never-trimmed set so a follow-up folded into a long in-flight turn —
    // whose live echo and JSONL twin are separated by thousands of intervening
    // events — still collapses to a single bubble. See `event-dedup.ts`.
    // Reassignable: a snapshot reset (below) replaces the whole window, so the
    // old keys must not suppress the fresh rows.
    let dedupe = createEventDeduper();
    // Highest server row id accepted on this subscription. A reconnect resumes
    // after the transport's last SSE id, but a row can still arrive twice (the
    // replay racing a live send), so the consumer keeps its own mark and drops
    // anything at or below it before dedupe. Id-less frames always pass.
    const highWater = createIdHighWater();
    // `replay_meta` frames seen on this subscription. The first is covered by
    // the `[task.id]` bootstrap fetch; every later one is a reconnect, which
    // refetches what the stream does not persist (see the handler below).
    let metaCount = 0;
    // Bookkeeping for that reconnect refetch: cards that land or resolve over
    // SSE while the request is in flight are merged into its response.
    const interactionRefetch = createInteractionRefetchTracker<PendingInteraction>();
    // Coalesce the open-time replay burst into one state update per batch. On
    // connect the server streams the whole history as one SSE frame per event;
    // each `onmessage` is its own event-loop task, so React can't auto-batch
    // them. Appending one-at-a-time meant N renders of the full list = O(N²) on
    // open. Buffering + a single flush makes it O(N). Dedup (below) stays
    // synchronous so it's unaffected by the batching.
    //
    // BUT a raw rAF is not a safe *delivery* guarantee: Electrobun runs in a
    // native macOS WKWebView, which suspends requestAnimationFrame while its
    // window is occluded / minimized / on another Space. If the user
    // backgrounds agetor mid-turn, the scheduled rAF never fires, buffered
    // events pile up, and the stream looks frozen until the window is
    // re-activated (which is why clicking back into agetor appeared to
    // "refresh" it). So the buffer races the rAF
    // against a setTimeout fallback (for when the webview isn't painting), and
    // we also drain on visibility/focus the instant the window returns. The
    // arm/flush bookkeeping (and the re-arm-after-flush invariant that fixes
    // the freeze) lives in `createEventBuffer` so it can be unit-tested.
    const FLUSH_FALLBACK_MS = 250;
    // Wall-clock connect time, used below to suppress poll kicks for the
    // first ~1s of a (re)connect. The SSE replay burst can contain many
    // historical `status`/`user` events (a big backlog dumps its whole
    // recent window in one go), and each used to fire an immediate
    // `runsPollKickRef`/`subagentsPollKickRef` call — a fetch storm at
    // panel-open time. Wall-clock time (rather than "has the first batch
    // flushed yet") is the right gate: a slow flush doesn't shrink the
    // window, and a burst that keeps arriving past 1s still degrades
    // gracefully into the debounce below rather than firing on every event.
    const CONNECT_SETTLE_MS = 1000;
    const connectedAtRef = { current: Date.now() };
    // Debounce for kicks that land after the settle window: at most one
    // poll-kick per second, trailing-edge, so a burst of live `status`/`user`
    // events (e.g. several follow-ups folding into a turn in quick
    // succession) can't each trigger their own fetch.
    const KICK_DEBOUNCE_MS = 1000;
    const lastKickAtRef = { current: 0 };
    let kickTimer: ReturnType<typeof setTimeout> | null = null;
    const debouncedKick = () => {
      const now = Date.now();
      const elapsed = now - lastKickAtRef.current;
      if (elapsed >= KICK_DEBOUNCE_MS) {
        lastKickAtRef.current = now;
        runsPollKickRef.current();
        subagentsPollKickRef.current();
        return;
      }
      if (kickTimer) return;
      kickTimer = setTimeout(() => {
        kickTimer = null;
        lastKickAtRef.current = Date.now();
        runsPollKickRef.current();
        subagentsPollKickRef.current();
      }, KICK_DEBOUNCE_MS - elapsed);
    };
    let lastFlushAt = 0;
    const buffer = createEventBuffer<StreamEvent>(
      (batch) => {
        // Trim from the front once the live window exceeds EVENTS_WINDOW_MAX
        // (see StreamEvent's `dbId` doc comment for how the new earliestId is
        // derived — saved rows always carry one, so it only fails to be when
        // the new front event was never saved). `eventsRef` mirrors
        // `events` synchronously so this math doesn't need React's
        // functional-setState form (which would run twice under StrictMode's
        // dev double-invoke and could double-decrement counters/side effects
        // if this logic lived inside it).
        //
        // The trim itself is deferred (see `eventWindowKeepCount` in
        // `lib/event-window.ts`) while the user is mid-history
        // (`!nearBottomRef.current`): trimming unconditionally deletes
        // content above the viewport on every flush, and with
        // `[overflow-anchor:none]` on the log container (see that div's
        // className comment below) there's no browser-side absorber left to
        // paper over the resulting jump — the reader would get yanked
        // forward with no pin path armed to catch it (`nearBottomRef` is
        // false, so neither pin fires, and "Load earlier"'s scroll-restore
        // only covers its own prepend). Deferral is hard-capped at 2x
        // `EVENTS_WINDOW_MAX` so memory still stays bounded for a reader who
        // never returns to the bottom; the jerk can still happen once that
        // cap is hit, which is the accepted trade-off.
        // A Cursor tool revision is another `tool_use` with the same id.
        // Fold it onto the row already in the window before the cap, so
        // partials do not push real transcript lines out.
        const merged = batch.some((event) => event.stream === "tool_use")
          ? foldToolUseRevisions([...eventsRef.current, ...batch])
          : [...eventsRef.current, ...batch];
        let next = merged;
        const keep = eventWindowKeepCount(merged.length, nearBottomRef.current, EVENTS_WINDOW_MAX, EVENTS_TRIM_SLACK);
        if (keep != null) {
          next = merged.slice(merged.length - keep);
          // The dropped rows are no longer held: "Load earlier" must bring them back, not skip them as already loaded.
          for (const dropped of merged.slice(0, merged.length - keep)) {
            if (dropped.dbId != null) loadedDbIdsRef.current.delete(dropped.dbId);
          }
          const front = next[0];
          const newEarliestId = front?.dbId ?? null;
          setEarliestId(newEarliestId);
          setHasMoreEarlier(newEarliestId != null);
          // A "Load earlier" page still in flight ends where the old front was:
          // prepending it would leave the rows dropped here unreachable.
          historyGenRef.current++;
          setLoadingEarlier(false);
        }
        eventsRef.current = next;
        setEvents(next);
        // A newer live MAIN-stream event landing for a run the rebuilt-from-
        // JSONL snapshot is currently masking means the snapshot is stale —
        // clear it so `displayedEvents` falls back to the live stream. This
        // is what un-freezes the panel when a post-`end_turn` background-
        // agent continuation keeps emitting into a run the panel already
        // considers finished (the snapshot only ever covers events observed
        // up to the moment it was captured). `rebuiltMaskRef` (defined below,
        // synced from `rebuilt`/`rebuiltRunIds`) is read fresh on every batch
        // rather than closed over at effect-setup time, since this callback
        // is created once per SSE subscription and would otherwise see a
        // stale snapshot. Clearing here does NOT touch `latestRun`, so the
        // auto-rebuild effect (deps: latestRun id/status/claudeSessionId)
        // does not immediately re-fire and re-mask — it only fires again
        // when the newest run itself next resolves.
        const mask = rebuiltMaskRef.current;
        if (mask) {
          const invalidated = batch.some((e) =>
            invalidatesRebuiltSnapshot(
              { maxLiveEventIdAtSnapshot: mask.maxLiveEventIdAtSnapshot, throughDbId: mask.throughDbId },
              e,
              mask.runIds,
            ),
          );
          if (invalidated) {
            clearRebuilt();
            setRebuildNote(null);
          }
        }
      },
      (flush) => {
        // Coalesce streaming flushes to ~12.5 Hz (80 ms floor) while keeping
        // the first flush after idle immediate on the next animation frame.
        // Cuts React render & O(N) pass rate ~5× during fast multi-task
        // streaming without adding noticeable latency; `flushNow` (focus /
        // visibility) still drains immediately.
        const FLUSH_MIN_INTERVAL_MS = 80;
        const now = performance.now();
        const elapsed = now - lastFlushAt;
        const runFlush = () => {
          lastFlushAt = performance.now();
          flush();
        };
        if (elapsed >= FLUSH_MIN_INTERVAL_MS) {
          const raf = requestAnimationFrame(runFlush);
          const timer = setTimeout(runFlush, FLUSH_FALLBACK_MS);
          return () => { cancelAnimationFrame(raf); clearTimeout(timer); };
        }
        let raf = 0;
        const delay = Math.max(0, FLUSH_MIN_INTERVAL_MS - elapsed);
        const gateTimer = setTimeout(() => {
          raf = requestAnimationFrame(runFlush);
        }, delay);
        const fallbackTimer = setTimeout(runFlush, FLUSH_FALLBACK_MS);
        return () => {
          clearTimeout(gateTimer);
          clearTimeout(fallbackTimer);
          if (raf) cancelAnimationFrame(raf);
        };
      },
    );
    // When the window comes back to the foreground, drain immediately rather
    // than waiting for a throttled timer/rAF to resume on its own.
    const onVisible = () => { if (document.visibilityState === "visible") buffer.flushNow(); };
    const onFocus = () => buffer.flushNow();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onFocus);
    const unsub = api.subscribeTask(
      task.id,
      (e) => {
        if (!highWater.accept(e.id)) return;
        if (!dedupe.accept(e)) return;
        if (e.stream === "interaction") {
          try {
            const req = JSON.parse(e.data) as PendingInteraction;
            // Same id is an update, not a duplicate. A Cursor card keeps its
            // id when the child exits and delivery becomes "restart-followup".
            interactionRefetch.noteArrived(req);
            setInteractions((cur) => mergePendingInteraction(cur, req));
          } catch { /* ignore malformed */ }
          return;
        }
        if (e.stream === "subagent") {
          // Live lifecycle delta for a background/sub agent — upsert into the tab
          // list instead of pushing to the log buffer. The agent's actual
          // transcript rides the normal user/assistant/tool_* streams (tagged
          // via `subagentId`) and flows through to `buffer.push` below.
          try {
            const { subagent } = JSON.parse(e.data) as SubagentEvent;
            setSubagentList((cur) => {
              const i = cur.findIndex((s) => s.id === subagent.id);
              if (i === -1) return [...cur, subagent];
              const next = cur.slice();
              next[i] = subagent;
              return next;
            });
          } catch { /* ignore malformed */ }
          return;
        }
        if (e.stream === "interaction_resolved") {
          // Server-side resolution (scraper auto-cancel, run cancellation,
          // delete) — drop the matching card so the UI doesn't keep
          // showing a stale prompt. The card's own submit handler also
          // calls `dismissInteraction(id)` directly; both paths are
          // idempotent under `id`-based filtering.
          try {
            const { id } = JSON.parse(e.data) as { id: string };
            resolvedInteractionIdsRef.current.add(id);
            interactionRefetch.noteResolved(id);
            setInteractions((cur) => cur.filter((x) => x.id !== id));
          } catch { /* ignore malformed */ }
          return;
        }
        // "Life sign" re-arm for the runs/subagents polls (see the poll-gating
        // block above): a `status` or `user` event is the rare, low-volume
        // signal that a run's lifecycle actually moved (started/hibernated/
        // ended, or a follow-up was sent) — worth an immediate poll kick.
        // Every other stream (assistant/thinking/tool_use/tool_result/stdout/
        // stderr) can arrive at high frequency mid-turn, so those only get the
        // cheap no-fetch `evaluate()`. Gated on wall-clock time since connect
        // so the open-time replay burst (which can contain many historical
        // status/user events) never turns into a fetch storm, and further
        // debounced to at most one kick/second so a rapid live burst past the
        // settle window can't do the same — see `CONNECT_SETTLE_MS`/
        // `debouncedKick` above.
        if (e.stream === "status" || e.stream === "user") {
          if (Date.now() - connectedAtRef.current < CONNECT_SETTLE_MS) {
            runsPollEvaluateRef.current();
            subagentsPollEvaluateRef.current();
          } else {
            debouncedKick();
          }
        } else {
          runsPollEvaluateRef.current();
          subagentsPollEvaluateRef.current();
        }
        // Tag with the next client-assigned id (see `StreamEvent`) — this
        // client id space is distinct from the server's own `RunEvent.id`
        // (present on every saved row, see its doc comment), and the
        // invalidation check above needs a monotonic ordering to tell a
        // genuinely new event from the ones already observed. Capture the
        // server id as `dbId` when present so the window-cap trim above can
        // derive an exact `earliestId` cursor without waiting on a "Load
        // earlier" page fetch.
        const dbId = e.id;
        if (typeof dbId === "number") loadedDbIdsRef.current.add(dbId);
        buffer.push({ ...e, id: nextEventIdRef.current++, dbId });
      },
      (meta) => {
        // First (successful) half of the stream-ready gate: this frame is
        // always the very first thing the server sends on (re)connect (see
        // below), so it's the earliest reliable signal that this task's
        // stream is actually live — clear the deferral for git-status/
        // PR-mergeability now instead of waiting out the fallback timer.
        markStreamReady();
        // The server sends `replay_meta` as the FIRST frame of every (re)connect
        // — including a reconnect `openEventStream` makes on its own after a network blip,
        // which reuses this same subscription/effect instance rather than
        // re-running it. Re-arming the settle window here (not just at effect
        // setup) is what makes the kick-storm suppression above cover BOTH the
        // initial open and every later reconnect's replay burst.
        connectedAtRef.current = Date.now();
        const kind = classifyReplayMeta(meta);
        if (kind === "snapshot") {
          // The server could not resume from our cursor (gap too large or the
          // cursor is ahead of it) and is sending today's fresh window. Throw
          // away everything built from the old window BEFORE those rows are
          // pushed — they follow this frame immediately. `nextEventIdRef` is
          // deliberately NOT reset: client ids stay monotonic for the life of
          // the subscription so `rebuilt-mask.ts` stays sound.
          buffer.discard();
          // Any "Load earlier" page still in flight belongs to the old
          // window — invalidate it and free the button for the new one.
          historyGenRef.current++;
          setLoadingEarlier(false);
          highWater.reset();
          dedupe = createEventDeduper();
          eventsRef.current = [];
          setEvents([]);
          loadedDbIdsRef.current = new Set();
          prevEventIdRef.current = -1;
          // Replace, don't merge: the fresh window is the only history we hold.
          setEarliestId(meta.earliestId);
          setHasMoreEarlier(meta.hasMore);
          // The JSONL splice masked the old window; drop it and let the
          // auto-rebuild effect recompute it for the current latest run.
          clearRebuilt();
          setRebuildNote(null);
          setRebuildEpoch((n) => n + 1);
          setActiveMatchId(null);
          nearBottomRef.current = true;
          followTopRef.current = 0;
          setStreamGapNotice(true);
        } else if (kind === "fresh") {
          // Never move the cursor FORWARD on a reconnect: a fresh
          // `replay_meta` reflects only the just-replayed window, which is
          // capped at EVENTS_REPLAY_LIMIT and so always starts later than
          // whatever earlier history "Load earlier" may have already paged in
          // before the reconnect. Losing that progress would silently re-show
          // a narrower "Load earlier" cursor (or hide it) after every SSE
          // drop — taking the min (treating null as "no bound yet") keeps
          // whichever cursor reaches furthest back. `hasMore` only ever grows
          // for the same reason: once we know older history exists, a later
          // replay that (re)confirms a narrower window can't un-know that.
          // (A `resumed` meta carries neither field and changes nothing: the
          // rows that follow are just the gap after our cursor.)
          setEarliestId((prev) =>
            prev == null ? meta.earliestId : meta.earliestId == null ? prev : Math.min(prev, meta.earliestId),
          );
          setHasMoreEarlier((prev) => prev || meta.hasMore);
        }
        // Every meta after the first is a reconnect. Pending interactions,
        // subagent lifecycle deltas and run status are live-only or polled, so
        // whatever the dropped connection missed is recovered here instead of
        // waiting for the next poll tick.
        if (metaCount++ > 0) {
          const token = interactionRefetch.begin();
          void api.listPendingInteractions(task.id).then((list) => {
            // Null: superseded by a newer refetch, or the task switched /
            // the effect cleaned up (cancel) — never apply a stale response.
            const settled = interactionRefetch.finish(token);
            if (!settled) return;
            setInteractions(mergeRefetchedInteractions(list, settled.arrived, settled.resolvedIds));
          }).catch(() => {
            // Keep the cards we have; the next reconnect tries again.
            interactionRefetch.finish(token);
          });
          runsPollKickRef.current();
          subagentsPollKickRef.current();
        }
      },
    );
    return () => {
      clearTimeout(readyTimer);
      interactionRefetch.cancel();
      buffer.dispose();
      if (kickTimer) clearTimeout(kickTimer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onFocus);
      unsub();
    };
  }, [task.id]);

  // Bootstrap any interactions that fired before the panel opened (race
  // between claude tool calls and the panel mount). The SSE subscription
  // picks up new ones from here on. The fetch is in flight while that
  // stream can update a card or resolve one, so the snapshot is merged
  // into the live list — replacing it would put the stale card back. A failed
  // fetch is retried (`bootstrapPendingInteractions`): the stream doesn't
  // replay a card raised before it subscribed, so giving up would hide that
  // card while its turn waits on it.
  useEffect(
    () => bootstrapPendingInteractions(
      () => api.listPendingInteractions(task.id),
      (list) => setInteractions((cur) => mergePendingInteractionSnapshot(cur, list, resolvedInteractionIdsRef.current)),
    ),
    [task.id],
  );

  // Stable identity so RunEventList's memoized block tree isn't invalidated
  // on every parent re-render (e.g. the 2s runs poll). `setInteractions` is a
  // stable setter, so the empty dep list is correct.
  const dismissInteraction = useCallback(
    (id: string) => {
      resolvedInteractionIdsRef.current.add(id);
      setInteractions((cur) => cur.filter((x) => x.id !== id));
    },
    [],
  );

  // ── Poll gating (runs + subagents) ────────────────────────────────────────
  // Both 2s polls below share the same "is there any reason to keep looking"
  // condition: a run in flight, a subagent running, or an interaction waiting
  // on the user. These booleans are read by each poll's own `evaluate()`
  // (defined inside the effect so it can start/stop that effect's own timer)
  // — refs, not plain closures, because `latestRun`/`subagentList`/
  // `interactions` change on every render without re-running the poll effects
  // (whose deps are just `[task.id, task.runId]` / `[task.id]`, deliberately,
  // so an interaction resolving doesn't reset an in-flight interval). The
  // kick/evaluate refs let the activity-change effect and the SSE handler
  // below reach into a poll effect that was set up earlier without needing it
  // in their own dependency arrays.
  const runActiveRef = useRef(false);
  const subagentActiveRef = useRef(false);
  const interactionPendingRef = useRef(false);
  // A note that an earlier build's session holds the task sits on a finished run and goes when that session does, with no
  // event of its own: the runs poll stays on while one shows (review M22).
  const legacyNoted = runs.some((r) => !!r.legacyNote);
  const legacyNotedRef = useRef(false);
  const runsPollKickRef = useRef<() => void>(() => {});
  const subagentsPollKickRef = useRef<() => void>(() => {});
  const runsPollEvaluateRef = useRef<() => void>(() => {});
  const subagentsPollEvaluateRef = useRef<() => void>(() => {});

  useEffect(() => {
    runActiveRef.current = latestRun?.status === "running";
    subagentActiveRef.current = subagentList.some((s) => s.status === "running");
    interactionPendingRef.current = interactions.length > 0;
    legacyNotedRef.current = legacyNoted;
    // Re-arm (or re-suspend) both polls now that the activity picture changed
    // — e.g. the latest run just resolved (stop) or a subagent just finished
    // while the run was already idle (also stop; the reverse case, a run/
    // subagent starting, is normally already covered by `task.runId`/mount
    // effects below, but this keeps both polls honest either way).
    runsPollEvaluateRef.current();
    subagentsPollEvaluateRef.current();
  }, [latestRun?.status, subagentList, interactions.length, legacyNoted]);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    // Skips a tick while the previous `load()` for this same task is still
    // in flight — a slow response (e.g. the server itself busy with another
    // task's session restore) must not let ticks pile up into a burst of
    // overlapping requests once it finally resolves. Reset on cleanup only
    // implicitly (the effect instance, and this closure's `inFlight`, don't
    // survive past task switch anyway).
    let inFlight = false;
    // A `kick()` (SSE live sign / focus / visibility) that arrives while a
    // load is already in flight would otherwise be silently dropped — record
    // it here and replay it once, right after the in-flight load settles, so
    // the signal that prompted the kick isn't lost.
    let pendingKick = false;
    const load = async () => {
      if (inFlight) { pendingKick = true; return; }
      inFlight = true;
      try {
        const list = await api.listRuns(task.id);
        if (cancelled) return;
        setRuns((prev) => reconcileById(prev, list, (r) => r.id));
        // First response for this task — flips the transcript's loading
        // skeleton off. Safe to call on every subsequent tick too: React
        // bails out a same-value `setState(true)` without a re-render.
        setRunsLoaded(true);
      } catch { /* task may have been deleted */ }
      finally {
        inFlight = false;
        if (pendingKick && !cancelled) {
          pendingKick = false;
          void load();
        }
      }
    };
    const stopTimer = () => { if (timer) { clearInterval(timer); timer = null; } };
    const startTimer = () => {
      if (timer) return;
      timer = setInterval(() => { if (!document.hidden) void load(); }, 2000);
    };
    // Mirrors whether the timer is currently (supposed to be) running.
    // `evaluate()` is called on every SSE frame during a mid-turn flood (see
    // the subscription effect's `runsPollEvaluateRef.current()` calls) — the
    // early return below skips the `document.hidden`/ref reads and the
    // start/stop call entirely once the desired state already matches,
    // rather than re-deriving and re-applying the same state on every event.
    let armed = false;
    // Paused while the window is hidden (nothing to repaint) or once the task
    // has gone fully idle (terminal run, no subagent running, no pending
    // interaction) — resumed by `kick()` below on visible/focus or a live-sign
    // SSE event, so a change on the server side is never missed for long.
    const evaluate = () => {
      const shouldRun = !document.hidden
        && (runActiveRef.current || subagentActiveRef.current || interactionPendingRef.current || legacyNotedRef.current);
      if (shouldRun === armed) return;
      armed = shouldRun;
      if (shouldRun) startTimer(); else stopTimer();
    };
    const kick = () => {
      if (!document.hidden) void load();
      evaluate();
    };
    runsPollKickRef.current = kick;
    runsPollEvaluateRef.current = evaluate;
    void load(); // initial load on mount always happens, regardless of gating
    evaluate();
    const onVisible = () => { if (document.visibilityState === "visible") kick(); };
    const onFocus = () => kick();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onFocus);
    return () => {
      cancelled = true;
      stopTimer();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onFocus);
    };
  }, [task.id, task.runId]);

  // Snapshot + poll the task's background/sub agents. The SSE `subagent` deltas
  // keep this fresh live; the poll is a reopen/reconnect backstop (mirrors the
  // runs poll). Merge rather than replace so an in-flight SSE delta isn't
  // clobbered by a slightly-stale poll. Same visibility/idle gating as the
  // runs poll above (own timer, shared activity refs).
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    // See the runs-poll effect above for why a tick is skipped while the
    // previous `load()` is still in flight.
    let inFlight = false;
    // See the runs-poll effect above for why a kick that arrives mid-flight
    // is recorded and replayed once, rather than silently dropped.
    let pendingKick = false;
    const load = async () => {
      if (inFlight) { pendingKick = true; return; }
      inFlight = true;
      try {
        const list = await api.listSubagents(task.id);
        if (cancelled) return;
        setSubagentList((cur) => {
          // Union by id: the poll (DB) is authoritative on status, but keep any
          // id we only know from a just-arrived SSE delta that the poll query
          // raced. Sort by spawn order so tabs don't reshuffle.
          const byId = new Map<string, Subagent>();
          for (const s of cur) byId.set(s.id, s);
          for (const s of list) byId.set(s.id, s);
          // Identity-preserving: hand back `cur` itself when nothing changed,
          // so this backstop poll can't re-render the whole open panel every
          // 2s while a run merely streams (see `reconcileById`).
          return reconcileById(
            cur,
            [...byId.values()].sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : 1)),
            (s) => s.id,
          );
        });
      } catch { /* task may have been deleted */ }
      finally {
        inFlight = false;
        if (pendingKick && !cancelled) {
          pendingKick = false;
          void load();
        }
      }
    };
    const stopTimer = () => { if (timer) { clearInterval(timer); timer = null; } };
    const startTimer = () => {
      if (timer) return;
      timer = setInterval(() => { if (!document.hidden) void load(); }, 2000);
    };
    // See the runs-poll effect above for why this early-returns on a no-op
    // state transition instead of re-deriving/re-applying on every call.
    let armed = false;
    const evaluate = () => {
      const shouldRun = !document.hidden
        && (runActiveRef.current || subagentActiveRef.current || interactionPendingRef.current);
      if (shouldRun === armed) return;
      armed = shouldRun;
      if (shouldRun) startTimer(); else stopTimer();
    };
    const kick = () => {
      if (!document.hidden) void load();
      evaluate();
    };
    subagentsPollKickRef.current = kick;
    subagentsPollEvaluateRef.current = evaluate;
    void load();
    evaluate();
    const onVisible = () => { if (document.visibilityState === "visible") kick(); };
    const onFocus = () => kick();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onFocus);
    return () => {
      cancelled = true;
      stopTimer();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onFocus);
    };
  }, [task.id]);

  // Holds a pre-prepend `{scrollHeight, scrollTop}` snapshot for the layout
  // effect just below to restore from — see that effect's doc comment.
  const scrollRestoreRef = useRef<{ prevScrollHeight: number; prevScrollTop: number } | null>(null);

  /**
   * "Load earlier messages" — fetches one older page (`beforeId = earliestId`)
   * and prepends it to `events`. Prepended events get a descending client id
   * from `prevEventIdRef` (see `StreamEvent`'s doc comment) and carry the
   * real server `dbId`, which is what lets a later window-cap trim re-derive
   * `earliestId` after eating into this history. Scroll position is
   * preserved by capturing the log's `scrollHeight`/`scrollTop` before the
   * prepend and restoring `scrollTop` by the height delta once the DOM has
   * grown (see the layout effect below) — the "simple approach" from the
   * plan rather than anchoring to a specific DOM node.
   */
  const loadEarlierEvents = useCallback(() => {
    if (earliestId == null || !hasMoreEarlier || loadingEarlier) return;
    const el = logRef.current;
    // Captured before the request — see `currentTaskIdRef`'s doc comment.
    // The panel isn't remounted on task switch, so a slow page fetch
    // resolving after the user has moved to a different task must not
    // prepend task A's history into task B's transcript state.
    const sentTaskId = task.id;
    // The task id alone isn't enough: a `snapshotRequired` reconnect
    // replaces the window under the same task — see `historyGenRef`.
    const sentGen = historyGenRef.current;
    // Taken now as well: if another panel tab is shown when the page lands,
    // the log is display:none and reads 0 for both.
    const sentScroll = el ? { prevScrollHeight: el.scrollHeight, prevScrollTop: el.scrollTop } : null;
    setLoadingEarlier(true);
    const fetchPage = (beforeId: number) => api.fetchTaskEventsPage(sentTaskId, beforeId);
    void (hidesToolCalls ? fetchPageThatShows(fetchPage, earliestId) : fetchPage(earliestId))
      .then((page) => {
        if (currentTaskIdRef.current !== sentTaskId || historyGenRef.current !== sentGen) return;
        // Defensive dedupe: `earliestId` can point past events this panel
        // already holds — e.g. an SSE reconnect moved it backward (see the
        // `replay_meta` handler's "never move forward" comment above), so a
        // page fetched from that cursor can legitimately overlap the tail of
        // what a previous fetch (or the live/replayed window) already loaded.
        const fresh = page.events.filter((ev) => !loadedDbIdsRef.current.has(ev.id));
        if (fresh.length > 0) {
          // Set BEFORE the prepend's setState: the pin effect below is a
          // layout effect declared AFTER this scroll-restore layout effect
          // (see that effect just below), so on the same commit the restore
          // runs first and the pin — reading `nearBottomRef` on every
          // `events` change — would immediately overwrite it if the ref
          // were still (stale) `true`. This flag is the only thing that
          // makes the pin skip that commit instead of clobbering the
          // restored scrollTop.
          // Rows that show nothing move nothing, and the log goes on following.
          if (!hidesToolCalls || dropLeadToolCalls(fresh).length > 0) nearBottomRef.current = false;
          const mapped: StreamEvent[] = fresh.map((ev) => {
            loadedDbIdsRef.current.add(ev.id);
            return { ...ev, id: prevEventIdRef.current--, dbId: ev.id };
          });
          if (el) {
            scrollRestoreRef.current = el.getClientRects().length > 0
              ? { prevScrollHeight: el.scrollHeight, prevScrollTop: el.scrollTop }
              : sentScroll;
          }
          const next = [...mapped, ...eventsRef.current];
          eventsRef.current = next;
          setEvents(next);
          // A JSONL snapshot stands in for every main row of its runs but
          // `status` (kept beside it), so it would hide the older rows just
          // fetched: show the stored rows instead. A page of status rows only
          // keeps the snapshot.
          if (rebuiltMaskRef.current && mapped.some((ev) => !ev.subagentId && ev.stream !== "status" && rebuiltMaskRef.current!.runIds.has(ev.runId))) {
            clearRebuilt();
            setRebuildNote(null);
          }
        }
        setEarliestId(page.earliestId);
        setHasMoreEarlier(page.hasMore);
      })
      .catch(() => { /* transient failure — button stays enabled to retry */ })
      .finally(() => {
        // Keyed on the generation, not the task id: a reset already cleared
        // the flag, and a page started after it owns the flag now — an
        // older request settling late must not re-enable the button under
        // it (A→B→A task switches included).
        if (historyGenRef.current === sentGen) setLoadingEarlier(false);
      });
  }, [task.id, earliestId, hasMoreEarlier, loadingEarlier, hidesToolCalls]);

  // A restore still pending from another task (its page landed while another
  // panel tab hid the log) must not move the next task's transcript.
  // Declared before the restore effect so it runs first on the switch commit.
  const scrollRestoreTaskRef = useRef(task.id);
  useLayoutEffect(() => {
    if (scrollRestoreTaskRef.current === task.id) return;
    scrollRestoreTaskRef.current = task.id;
    scrollRestoreRef.current = null;
  }, [task.id]);

  /** True while a card is being answered: it was put back where it was, and nothing else may scroll the log. */
  const holdCard = useCallback((): boolean => {
    const el = logRef.current;
    const card = cardHold.settle();
    if (!el) return false;
    if (card === null) {
      if (!cardHold.active()) followAfterCardRef.current = false;
      return false;
    }
    if (card === "over") {
      if (followAfterCardRef.current) nearBottomRef.current = true;
      followAfterCardRef.current = false;
      return false;
    }
    const fromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (nearBottomRef.current && fromBottom >= NEAR_BOTTOM_PX) {
      nearBottomRef.current = false;
      followAfterCardRef.current = true;
    }
    followTopRef.current = el.scrollTop;
    // What came below moved nothing, so no scroll event says it.
    setShowJumpLatest(fromBottom > JUMP_LATEST_PX);
    return true;
  }, [cardHold]);

  // Restores scroll position after "Load earlier" prepends older events above
  // the current viewport — without this the browser leaves `scrollTop`
  // unchanged, which visually yanks the previously-visible content down by
  // however tall the newly-inserted history is. Runs after every commit (the
  // ref-guarded early return keeps that cheap) rather than being keyed to a
  // dependency, since the meaningful trigger is "did `loadEarlierEvents` just
  // prepend", not any particular prop.
  useLayoutEffect(() => {
    const pending = scrollRestoreRef.current;
    if (!pending) return;
    const el = logRef.current;
    // A hidden log (another panel tab shown) has no layout: keep the
    // restore for the commit that shows the Conversation pane again.
    if (el && el.getClientRects().length === 0) return;
    scrollRestoreRef.current = null;
    if (!el || holdCard()) return;
    const delta = el.scrollHeight - pending.prevScrollHeight;
    el.scrollTop = pending.prevScrollTop + delta;
  });

  // Two complementary pin-to-bottom paths, both gated on `nearBottomRef` so
  // a user who scrolled up to read history is never yanked back down:
  //   1. On every event / rebuild / interaction change, scroll once as a
  //      layout effect — pre-paint, before the browser gets a chance to
  //      dispatch any scroll event of its own. This is the cheap backstop:
  //      it only fires on the dependencies listed below, so it covers
  //      commits that change content without changing either box the
  //      ResizeObserver watches, and it also recovers any pin that path 2
  //      skipped under the suppression window (see below) once the next
  //      real growth or a dependency change comes through. Running
  //      pre-paint (not as a passive effect) matters most on a violent
  //      commit — e.g. the live→rebuilt `displayedEvents` swap, where every
  //      event's key changes and the whole transcript remounts. The two
  //      changes here are jointly, not independently, sufficient:
  //      `[overflow-anchor:none]` (see the container's className comment)
  //      removes native anchoring as a competing `scrollTop` writer — left
  //      enabled, it runs during layout, which happens AFTER layout
  //      effects, so even with the pin converted to `useLayoutEffect` an
  //      anchoring-driven jump would still land after the pin and override
  //      it. The layout-effect conversion, in turn, closes the remaining
  //      window where a same-frame scroll event could latch `nearBottomRef`
  //      false before the pin gets a chance to read it. With both in place,
  //      the pin runs while `nearBottomRef` still holds its pre-commit
  //      value, and no post-effect scroll adjustment is left that could
  //      latch it false first.
  //   2. A ResizeObserver on both the scroll container (`logRef`) and the
  //      content wrapper (`logContentRef`) below. The container's own box
  //      shrinks when something mounts above it in the flex column —
  //      `SubagentTabs` or a terminal tab strip resolving from an async
  //      list fetch — which otherwise leaves the log short with no event to
  //      hook. The content wrapper's height grows asynchronously for
  //      reasons invisible to path 1's dependency list: replay-buffer
  //      flushes landing on their own timer, markdown/code block layout
  //      settling after mount, and a `UserMessageBlock`'s "Show more"
  //      toggle appearing once it measures itself. Observing both, rather
  //      than enumerating every async cause as a dependency, makes the pin
  //      self-healing against future async widgets. Both paths now run
  //      pre-paint (path 1 as a layout effect, this one via ResizeObserver's
  //      own pre-paint delivery in the same rendering opportunity as the
  //      resize), so neither is "ahead" of the other in the sense that used
  //      to matter; ResizeObserver still earns its keep as a separate path
  //      because it fires on box-size changes path 1's dependency list
  //      can't see (see above). Assigning `scrollTop` does not change
  //      either observed element's size, so the pin can't feed back into
  //      its own observer; the resulting scroll event just re-confirms
  //      `nearBottomRef` as true. Mount-scoped (`[]`) is correct —
  //      `RunPanelBody` doesn't remount on task switch, so both refs stay
  //      attached to the same DOM nodes across tasks and a fresh
  //      `observe()` isn't needed per task.
  //
  //      Two additional guards keep path 2 from hijacking a user-initiated
  //      resize (e.g. expanding/collapsing a "Show more" toggle while
  //      parked near the bottom):
  //        - `pinSuppressUntilRef`, armed for a short window by any
  //          pointerdown inside the log (see `onPointerDownCapture` below),
  //          skips the pin entirely so it doesn't fight a deliberate toggle
  //          or the `pendingAdjustRef` scroll compensation in
  //          `UserMessageBlock`.
  //        - `prevDist`, the distance-from-bottom computed from box sizes
  //          tracked across deliveries, re-checks bottom-proximity against
  //          the pre-resize layout rather than trusting `nearBottomRef`
  //          alone — that ref is latched by scroll events, which WebKit can
  //          throttle during momentum scrolling, so it can still read stale
  //          `true` mid-fling. `el.scrollTop` read synchronously is always
  //          current even when scroll events lag, so the pre-resize
  //          distance is trustworthy where the latched ref may not be.
  //
  // Before either of them, a card that is being answered stays where it is
  // (`holdCard`).
  useLayoutEffect(() => {
    if (holdCard() || !nearBottomRef.current) return;
    const el = logRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    followTopRef.current = el.scrollTop;
  }, [events, rebuilt, interactions.length, activeStream, holdCard]);

  useEffect(() => {
    const el = logRef.current;
    const content = logContentRef.current;
    if (!el || !content) return;
    let lastScrollHeight = el.scrollHeight;
    let lastClientHeight = el.clientHeight;
    const ro = new ResizeObserver(() => {
      const prevDist = lastScrollHeight - el.scrollTop - lastClientHeight;
      // Update tracked sizes from the current element before any early
      // return, so the next delivery's `prevDist` stays correct even on a
      // delivery that itself skips the pin (suppressed, or not near bottom).
      lastScrollHeight = el.scrollHeight;
      lastClientHeight = el.clientHeight;
      if (holdCard()) return;
      if (performance.now() < pinSuppressUntilRef.current) return;
      if (!nearBottomRef.current) return;
      if (prevDist >= NEAR_BOTTOM_PX) return;
      el.scrollTop = el.scrollHeight;
      followTopRef.current = el.scrollTop;
    });
    ro.observe(el);      // viewport shrink: SubagentTabs / terminals mounting above
    ro.observe(content); // content growth: replay flushes, markdown, "Show more" toggles
    return () => ro.disconnect();
  }, [holdCard]);

  // Auto-rebuild from the latest run's on-disk JSONL when the run is
  // finished and has a claude session id. The persisted `run_events`
  // rows were truncated by an older agetor mapper (tool inputs capped
  // at 500 chars), so the JSONL is the canonical source. Skips while
  // a run is in flight (live tailing is still appending) and codex
  // (no JSONL transcript).
  //
  // This effect's deps are ONLY `latestRun` id/status/claudeSessionId plus
  // `rebuildEpoch`, which is deliberate and load-bearing: when the SSE
  // batch-flush callback above detects a newer live event for a masked run
  // and calls `setRebuilt(null)`/`setRebuildNote(null)`, none of those three fields
  // change (the run itself hasn't — its status is still whatever it was),
  // so this effect does NOT re-run and immediately re-mask the stream it
  // was just un-frozen from. It only fires again — legitimately re-snapshot-
  // ting — when the newest run's own id/status/sessionId next changes, i.e.
  // when a later run resolves. This is what makes clearing the snapshot on a
  // background-agent continuation's post-`end_turn` activity actually stick
  // instead of flapping. `rebuildEpoch` is bumped ONLY by a snapshot reset
  // (the reconnect fell back to a fresh window and dropped `rebuilt`), so it
  // re-runs the JSONL splice for the current latest run against the new window
  // exactly like first open — and, bumping on that one event only, it keeps
  // the no-re-mask-after-invalidation property above.
  useEffect(() => {
    if (!latestRun) return;
    if (latestRun.status === "running") {
      // The newest run just became "running" again — e.g. a background-agent
      // continuation turn that shares `claudeSessionId` with the run the
      // current `rebuilt` snapshot was captured from, whose first live events
      // can land before the 2s runs-poll updates `runs`/`latestRun` (see
      // `rebuiltRunIds` and the SSE batch-flush invalidation above). If a
      // snapshot is still set at that point, `displayedEvents` will mask the
      // new run's live events behind it — and because this effect only
      // re-fires on `latestRun` id/status/claudeSessionId changes, the
      // freeze would persist until the run resolves. Clear eagerly instead:
      // "the newest run is live again ⇒ no snapshot should mask the stream."
      // Functional updaters read the current value without adding
      // `rebuilt`/`rebuildNote` to this effect's deps, so this can't loop —
      // clearing them doesn't change `latestRun`, the only thing gating
      // re-runs, and is a no-op (bails to the same reference) once already
      // clear.
      clearRebuilt();
      setRebuildNote((prev) => (prev ? null : prev));
      return;
    }
    if (!latestRun.claudeSessionId) return;
    const sessionId = latestRun.claudeSessionId;
    let cancelled = false;
    // The coverage boundary: everything received before the request is in the transcript the core reads.
    const boundary = nextEventIdRef.current - 1;
    // Bounded to EVENTS_WINDOW_MAX — the same cap the live stream itself is
    // held to (see the SSE batch-flush trim above). Without a limit here, the
    // auto-rebuild silently replaced the panel's bounded window with an
    // unbounded full-session dump on every run completion, defeating the
    // whole point of capping live/replayed history (code review finding).
    void api.rebuildRunEvents(latestRun.id, EVENTS_WINDOW_MAX).then((res) => {
      if (cancelled) return;
      if (res.events.length > 0) {
        // Output received during the rebuild may be missing from it: stay on the live stream.
        if (!installRebuild(sessionId, res.events, boundary, res.throughEventId)) return;
        setRebuildNote(`Loaded ${res.events.length} events from session JSONL.`);
        // The rebuild itself has no DB row ids to page from (JSONL events are
        // synthesized, not persisted `run_events` rows), so this only ever
        // grows the affordance's visibility — it never clobbers an
        // `earliestId` cursor the live/replayed stream already established.
        if (res.hasMore) setHasMoreEarlier(true);
      } else if (res.reason) {
        setRebuildNote(res.reason);
      }
    }).catch(() => { /* network blip — stay on streamed events silently */ });
    return () => { cancelled = true; };
  }, [latestRun?.id, latestRun?.status, latestRun?.claudeSessionId, rebuildEpoch]);

  /** All run ids that share `rebuilt.sessionId`. A single claude session
   *  spans every turn within one agent host session, and each turn is its own
   *  run row, so the rebuild's events stand in for events from any run
   *  with that sessionId — not just the latest one. */
  const rebuiltRunIds = useMemo(() => {
    if (!rebuilt) return null;
    const ids = new Set<string>();
    for (const r of runs) {
      if (r.claudeSessionId === rebuilt.sessionId) ids.add(r.id);
    }
    return ids;
  }, [rebuilt, runs]);

  /** Live mirror of `{ maxLiveEventIdAtSnapshot, runIds }` derived from
   *  `rebuilt`/`rebuiltRunIds`, read by the SSE batch-flush callback in the
   *  subscription effect above. That callback is created once per task
   *  subscription and closes over whatever `rebuilt`/`rebuiltRunIds` were at
   *  effect-setup time — without this ref it would keep checking against a
   *  stale (or even already-cleared) snapshot instead of the current one.
   *  `null` (no active snapshot) short-circuits the check entirely. */
  //  The ref is set and cleared where `rebuilt` is (`installRebuild`,
  //  `clearRebuilt`), never by this effect: an effect still pending from an
  //  earlier render would put back a mask a later install replaced. The effect
  //  only follows the run ids of the snapshot the ref already holds.
  useEffect(() => {
    const mask = rebuiltMaskRef.current;
    if (mask && rebuilt && rebuiltRunIds && mask.owner === rebuilt) {
      rebuiltMaskRef.current = { ...mask, runIds: rebuiltRunIds };
    }
  }, [rebuilt, rebuiltRunIds]);

  /** The task's own (main) agent events — everything not tagged to a subagent.
   *  The rebuild-from-JSONL path only ever covers the main session transcript,
   *  so it splices against these. */
  const mainEvents = useMemo(() => events.filter((e) => !e.subagentId), [events]);

  /** Merged usage / fx provider / title / recovery per run, each keyed by
   *  `runId` — feed the run-row chips in `RunsList` (usage/provider/title)
   *  and the bottom-of-transcript recovery notices below (`recoveryByRunId`
   *  — see `liveRecoveryNotice`/`pausedRecovery`). Sourced from the raw
   *  (unfiltered) `events` state rather than `displayedEvents` so the chips
   *  stay correct regardless of which subagent tab is active or whether a
   *  JSONL rebuild snapshot has spliced the main stream. `events` arrives in
   *  arrival order, so folding every usage sentinel through `mergeFxUsage`
   *  (a shallow `{...prev, ...next}`) in order naturally keeps the latest
   *  value per key — the `usage_update` half (`used`/`size`/`cost`) and the
   *  per-turn half (`turn`, from the `session/prompt` result) can arrive as
   *  separate sentinel chunks on the same run, so a plain last-wins
   *  overwrite would clobber whichever half arrived first — while the
   *  provider/title/recovery maps are plain last-wins (each sentinel —
   *  `fx-provider:`/`fx-title:`/`fx-recovery:` — is already a complete
   *  value; for recovery specifically, the newest sentinel for a run is
   *  exactly the state that matters, since fx emits one per retry attempt
   *  plus a final terminal one). Which kinds feed which sentinel is
   *  `runStatusSentinels`' contract; kinds that emit none are skipped there
   *  (scanning the full, possibly windowed, event list on every render for
   *  them would be pure waste), and the four maps come out of a single pass
   *  over `events` so a streamed fx task doesn't pay for four independent full
   *  scans of the same (up to `EVENTS_WINDOW_MAX`-sized) array on every
   *  chunk. Note the same
   *  windowing applies here as everywhere else `events` is read: once an
   *  older run's events slide out of the kept window
   *  (`eventWindowKeepCount`/`EVENTS_WINDOW_MAX`), its chips (and any
   *  recovery notice derived from it) disappear too — intended, not a bug
   *  to chase. */
  const { usageByRunId, providerByRunId, titleByRunId, recoveryByRunId } = useMemo(
    () => runStatusSentinels(events, kind),
    [events, kind],
  );

  /** Background/sub-agent events bucketed by subagent id, in arrival order. */
  const subagentEventsById = useMemo(() => {
    const m = new Map<string, RunEvent[]>();
    for (const e of events) {
      if (!e.subagentId) continue;
      const arr = m.get(e.subagentId);
      if (arr) arr.push(e);
      else m.set(e.subagentId, [e]);
    }
    return m;
  }, [events]);

  /** Events for whichever stream the tab strip has selected. For "main", splice
   *  `rebuilt` in by dropping events from runs that share its sessionId and
   *  appending the rebuilt set (earlier sessions stay visible). A subagent tab
   *  shows that subagent's transcript directly (no rebuild path applies).
   *
   *  `status` events are the one exception to "drop the rebuilt run's live
   *  events": they're synthesized by the orchestrator (e.g. "session
   *  hibernated after idle…"), never appear in the JSONL transcript, and so
   *  can never duplicate against `rebuilt.events` — dropping them would just
   *  hide legitimate lifecycle notices for as long as the rebuild snapshot is
   *  active. Kept in original arrival order, then re-sorted by `ts` against
   *  the appended rebuild set (whose synthetic timestamps are anchored at the
   *  run's start, not real wall-clock time) so a status event doesn't jump to
   *  the wrong end of the transcript. */
  // `collapseRepeatedStatusChips` MUST run here — not inside `RunEventList`'s
  // `normalised` memo — because `findMatchingEventIds` below derives each
  // match's id from an event's own position in `displayedEvents`, and that
  // same array (uncollapsed) is what supplied the `data-evid` index at render
  // time. Collapsing downstream of this memo would shorten the rendered
  // array while search still matched against the longer, uncollapsed one,
  // scrolling/highlighting the wrong block whenever history has duplicate
  // permission-mode chips (review-caught bug). Doing it here keeps search,
  // todo-progress, and rendering all reading from one shared index space.
  // `dropHiddenToolEvents` runs here for the same reason: an internal tool
  // call (and its answer) must vanish from the index space search matches
  // against, not just from the rendered blocks. So must the tool calls that the
  // chat of a project leaves out (`dropLeadToolCalls`, below).
  const nextStreamEvents = useMemo(() => {
    if (activeStream !== "main")
      return collapseRepeatedStatusChips(dropHiddenToolEvents(subagentEventsById.get(activeStream) ?? []));
    const main = rebuilt && rebuiltRunIds ? withRebuilt(mainEvents, rebuilt.events, rebuiltRunIds) : mainEvents;
    // After the rebuilt events are in: a rebuilt turn has a "turn complete" of its own.
    return collapseRepeatedStatusChips(dropHiddenToolEvents(dropTurnBookkeeping(main, inChat)));
  }, [activeStream, subagentEventsById, mainEvents, rebuilt, rebuiltRunIds, inChat]);
  // A batch that only touched another stream (a busy subagent, while Main is
  // shown) keeps the previous array, so the transcript is not rebuilt for it.
  const streamEvents = useSameItems(nextStreamEvents);
  const displayedEvents = useSameItems(
    useMemo(() => (hidesToolCalls ? dropLeadToolCalls(streamEvents) : streamEvents), [hidesToolCalls, streamEvents]),
  );

  /** The current to-do list for whichever stream is selected. Claude re-emits
   *  the whole TodoWrite list on every change, so this is a latest-wins scan
   *  (see lib/todo-progress.ts). Memoized on `streamEvents` alone — it is
   *  recomputed on every SSE frame, so it must stay a single O(n) pass. Those,
   *  because the list is written with tool calls, which a chat may leave out. */
  const todoProgress = useMemo(() => deriveTodoProgress(streamEvents), [streamEvents]);

  // `findMatchingEventIds` (lib/event-search.ts) takes `displayedEvents`
  // straight — it derives each event's search id from its own position in
  // the array, so there's no separate pre-mapped/id-tagged array to build
  // or memoize here. (It matches a `user` event against its NORMALIZED text —
  // lead-in stripped, `<pasted_content>` unwrapped — i.e. what the bubble
  // actually shows; see `searchableEventText`.)
  // On a step task's Main stream, a handoff block is indexed by its field
  // VALUES (what the card and its modal show), not its JSON keys — D10.
  const matches = useMemo(
    () => findMatchingEventIds(displayedEvents, searchQuery, { handoffCards: handoffCardsOn }),
    [displayedEvents, searchQuery, handoffCardsOn],
  );

  // Derived purely for display — no state, so there's no "0/0" flash before
  // an effect catches up and no risk of the position silently desyncing from
  // `activeMatchId`/`matches`. `-1` (no match) renders as "0/0" below.
  const activeMatchPosition = resolveActiveMatchIndex(matches, activeMatchId);

  // A splice/clear of the JSONL-rebuild snapshot swaps `displayedEvents` out
  // from under the current scope exactly like a tab/task switch does (the
  // positional ids `matches` holds no longer refer to the same events), so
  // its identity has to be part of the scope key below. `maxLiveEventIdAtSnapshot`
  // is set fresh every time a snapshot is (re)captured for a session, so
  // `sessionId:maxLiveEventIdAtSnapshot` is a stable id for "this particular
  // rebuild snapshot" — distinct from both "no snapshot" and any prior
  // snapshot of the same session.
  const rebuiltScopeKey = rebuilt ? `${rebuilt.sessionId}:${rebuilt.maxLiveEventIdAtSnapshot}` : "";

  // Resolve which match is active whenever the match set changes — either
  // because the query changed, or because `displayedEvents` shifted under an
  // open search (new streamed events, a JSONL rebuild splice, or a tab/task
  // switch). `activeMatchId` is read directly from the render closure rather
  // than a ref: since this effect's callback is recreated fresh every render
  // but only *invoked* when `matches` changes, the value captured is exactly
  // "whatever was active before this recompute" — precisely the `prevActiveId`
  // `resolveActiveMatchIndex` wants. Deliberately excludes `activeMatchId`
  // from deps: including it would make the effect re-fire the moment it sets
  // it, driven by its own write instead of a genuine match-set change (the
  // `nextId !== activeMatchId` guard would still no-op on that redundant run,
  // but there's no reason to pay for it).
  //
  // A tab/task switch OR a rebuild-snapshot splice reuses this SAME effect
  // rather than a separate reset: `matches` are positional indices scoped to
  // `displayedEvents`, so an id that was active before any of those changes
  // is a coincidence, not a carry-over — `searchScopeRef` detects the change
  // and forces `prevActiveId` to `null` so the resolution can't accidentally
  // "keep" an unrelated index that happens to also be a match in the new
  // scope.
  const searchScopeRef = useRef<string>(`${task.id}:${activeStream}:${rebuiltScopeKey}:${hidesToolCalls}`);
  useEffect(() => {
    const scopeKey = `${task.id}:${activeStream}:${rebuiltScopeKey}:${hidesToolCalls}`;
    const scopeChanged = scopeKey !== searchScopeRef.current;
    searchScopeRef.current = scopeKey;
    const prevActiveId = scopeChanged ? null : activeMatchId;
    const idx = resolveActiveMatchIndex(matches, prevActiveId);
    const nextId = idx >= 0 ? matches[idx]! : null;
    if (nextId !== activeMatchId) setActiveMatchId(nextId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [matches, task.id, activeStream, rebuilt, rebuiltScopeKey, hidesToolCalls]);

  // Highlight + scroll the active match imperatively rather than through a
  // React prop/memo dep: `RunEventList`'s `blocks` memo used to take
  // `activeMatchId` as a dep purely so it could stamp a highlight class on
  // one wrapper div, which meant re-deriving (and re-diffing) the ENTIRE
  // block tree on every match navigation. Toggling classList directly on
  // the previous/next `[data-evid]` element is O(1) instead. Runs after the
  // resolve effect above (and after any tab/task/rebuild-scope switch), so by
  // the time this fires `activeMatchId` already points at an event rendered
  // in the CURRENT `displayedEvents`.
  useEffect(() => {
    const HIGHLIGHT_CLASSES = ["ring-1", "ring-primary/60", "bg-primary/5", "rounded-md"];
    const prev = highlightedElRef.current;
    if (prev) {
      prev.classList.remove(...HIGHLIGHT_CLASSES);
      highlightedElRef.current = null;
    }
    if (activeMatchId === null) {
      jumpIntentRef.current = false;
      return;
    }
    const el = logRef.current?.querySelector<HTMLElement>(`[data-evid="${activeMatchId}"]`);
    if (!el) {
      jumpIntentRef.current = false;
      return;
    }
    el.classList.add(...HIGHLIGHT_CLASSES);
    highlightedElRef.current = el;
    // The scrollIntoView below can land the log outside the "near bottom"
    // band (or an SSE flush landing in the same tick could otherwise yank
    // the view back to the bottom before the browser paints the scroll) —
    // clear it immediately so neither auto-scroll path fights the jump.
    nearBottomRef.current = false;
    // Only an explicit jump (Enter / Shift+Enter / the ↑↓ nav buttons — see
    // `jumpIntentRef`) auto-expands a collapsed tool-call card; a keystroke
    // re-resolving the active match while typing gets the highlight + scroll
    // below but not the dispatch, so narrowing a query doesn't leave a trail
    // of force-expanded cards.
    const isExplicitJump = jumpIntentRef.current;
    jumpIntentRef.current = false;
    // `detail.query` lets a listener that shows only part of its content
    // inline (the formatted handoff card) tell whether the match is visible
    // or only inside its modal (`ExpandOnJumpDetail`, D10).
    if (isExplicitJump) {
      el.dispatchEvent(new CustomEvent(EXPAND_EVENT, { bubbles: true, detail: { query: searchQueryRef.current } }));
    }
    el.scrollIntoView({ block: "center" });
    if (isExplicitJump) {
      // The dispatch above can expand a collapsed card AFTER this
      // scrollIntoView already centered it at its collapsed height — the
      // newly revealed body then pushes the matched text below the fold.
      // Re-center on the next frame, once the expand's re-render has
      // committed and the browser has laid out the taller card.
      requestAnimationFrame(() => el.scrollIntoView({ block: "center" }));
    }
  }, [activeMatchId, jumpSeq]);

  // Tell the handoff cards which search is on screen, so a card's "Match in
  // handoff" hint clears when the search closes or its query changes.
  useEffect(() => {
    publishHandoffSearchSession({ open: searchOpen, query: searchQuery });
  }, [searchOpen, searchQuery]);
  useEffect(() => () => publishHandoffSearchSession({ open: false, query: "" }), []);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchQuery("");
    setActiveMatchId(null);
  }, []);

  const stepSearch = useCallback((dir: 1 | -1) => {
    jumpIntentRef.current = true;
    setJumpSeq((n) => n + 1);
    setActiveMatchId((cur) => {
      const idx = matches.indexOf(cur ?? -1);
      const next = stepMatchIndex(matches.length, idx, dir);
      return next >= 0 ? matches[next]! : null;
    });
  }, [matches]);

  // Cmd/Ctrl+F opens the search bar and focuses its input (or, if the bar is
  // already open, re-selects the existing query so typing replaces it
  // outright) while the panel is actually open — not mid-close-animation or
  // pre-mount, matching the panel's own Escape-to-close listener's `if
  // (!open) return;` gate. Guarded the same way that listener guards against
  // a higher-priority dismissable layer (modal dialog / open search-select
  // popover) so it doesn't hijack the browser/OS's own find behavior — or a
  // dialog's own input — while one of those is up. Also bails when focus is
  // inside a terminal pane (`.xterm` — see TerminalView.tsx, which mounts
  // xterm.js's own container carrying that class): Cmd/Ctrl+F there should
  // reach the shell/program running in the PTY, not this panel's search.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      // The effect's `if (!open) return;` gate above only controls
      // attachment — it can't see a close that happened after this effect
      // last ran but before the deferred re-render that would detach it.
      // This ref check makes the handler itself inert during that window,
      // so the board's own listener (App.tsx) is the only one that acts on
      // a chord landing there.
      if (!openRef.current) return;
      if (!isFindShortcut(e, IS_MAC_PLATFORM)) return;
      // See `FIND_SHORTCUT_BLOCKING_LAYERS`'s doc comment for the escape-only carve-out.
      if (document.querySelector(FIND_SHORTCUT_BLOCKING_LAYERS)) return;
      if ((e.target as Element | null)?.closest?.(".xterm")) return;
      // Beside a chat are the project's tasks, with a search of their own: the chat takes the chord only from within.
      if (inChat && !(e.target as Element | null)?.closest?.(PROJECT_CHAT_SELECTOR)) return;
      e.preventDefault();
      setPanelTab("conversation");
      if (searchOpen) {
        // Another tab may be showing, so the Conversation pane (and the
        // input in it) is display:none until the tab switch renders.
        requestAnimationFrame(() => {
          searchInputRef.current?.focus();
          searchInputRef.current?.select();
        });
        return;
      }
      setSearchOpen(true);
      // The input isn't mounted yet on the render this triggers (the bar
      // renders conditionally on `searchOpen`) — focus after the next paint.
      requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, searchOpen, inChat]);

  // Escape closes the search bar regardless of where focus currently is
  // within the panel (not just while the input itself is focused) — matching
  // "Escape peels one layer at a time" from the panel's own listener. Gated
  // on `searchOpen` so it's only attached while there's something to close,
  // and bails on the same higher-priority dismissable layers (modal dialog /
  // open search-select popover / floating quote pill) as every other
  // document-level listener here so Escape closes the topmost layer first
  // instead of skipping straight to the search bar underneath it.
  useEffect(() => {
    // A chat's search stays as it is under an open task panel, which has the key then.
    if (!searchOpen || (inChat && !open)) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Already handled by a layer above (see the panel-close listener).
      if (e.defaultPrevented) return;
      // A held board card owns this Escape (dnd-kit puts it back).
      if (document.querySelector(`${ESCAPE_HIGHER_LAYERS}, ${BOARD_DRAG_SELECTOR}`)) return;
      e.preventDefault();
      closeSearch();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [searchOpen, closeSearch, inChat, open]);

  /** The cards a turn waits for. A question of a project's orchestrator holds
   *  nothing up: it works on, and the user can write to it. */
  const holdingCards = interactions.filter(holdsTurn).length;

  /** Indicator mode for the bottom-pinned heartbeat. A follow-up sent while
   *  the agent is working is folded into the active run (the backend pastes it
   *  into the live session — no new run row), so there's only ever one
   *  in-flight run per task: the heartbeat is simply on ("Agent is working…")
   *  or off. Hidden while an interaction card is up. */
  const indicatorMode: RunIndicatorMode = useMemo(() => {
    // A background-agent tab's heartbeat tracks that subagent's own status,
    // independent of the main turn (the parent turn may already be in `review`
    // while a background workflow keeps running).
    if (activeStream !== "main") {
      const s = subagentList.find((x) => x.id === activeStream);
      return s?.status === "running" ? "active" : "off";
    }
    if (holdingCards > 0) return "off";
    return runs.some((r) => r.status === "running") ? "active" : "off";
  }, [activeStream, subagentList, holdingCards, runs]);

  /** Summary for the "Holding in running" line on the Main stream: the turn
   *  itself has resolved (no run is `running`, no interaction card is up) but
   *  the card is still parked in the `running` column because background work
   *  (a Monitor, a bg shell, a workflow, or an in-session subagent) hasn't
   *  settled yet — see `holdForSubagents` in orchestrator.ts, the DB-side
   *  predicate this line explains to the user. `null` whenever nothing is
   *  held, so the render site can gate on a single truthy check. Cheap: one
   *  pass over `subagentList`, which the 2s poll already rebuilds regardless.
   */
  const holdSummary = useMemo(() => {
    if (activeStream !== "main") return null;
    if (task.column !== "running") return null;
    if (holdingCards > 0) return null;
    if (runs.some((r) => r.status === "running")) return null;
    if (!anySubagentRunning(subagentList)) return null;
    const running = subagentList.filter((s) => s.status === "running");
    let monitors = 0;
    let shells = 0;
    let workflows = 0;
    let agents = 0;
    for (const s of running) {
      if (s.parentKind === "monitor") monitors++;
      else if (s.parentKind === "bg_session") shells++;
      else if (s.parentKind === "workflow") workflows++;
      // Task-tool subagents, workflow agents, OpenCode child sessions and
      // Copilot / Antigravity subagents all read as agents.
      else agents++;
    }
    const parts: string[] = [];
    if (monitors > 0) parts.push(`${monitors} monitor${monitors > 1 ? "s" : ""}`);
    if (shells > 0) parts.push(`${shells} shell${shells > 1 ? "s" : ""}`);
    if (workflows > 0) parts.push(`${workflows} workflow${workflows > 1 ? "s" : ""}`);
    if (agents > 0) parts.push(`${agents} agent${agents > 1 ? "s" : ""}`);
    return parts.length > 0 ? `Holding in running — ${parts.join(" · ")} still active` : null;
  }, [activeStream, task.column, holdingCards, runs, subagentList]);

  // The run-status RunEventList uses to gate its bottom heartbeat. On a
  // background-agent tab this must reflect THAT subagent's status, not the main
  // run's — otherwise a subagent still running after the parent turn resolved
  // to `review` (the core background-workflow case) would have its heartbeat
  // suppressed because the main run reads `succeeded`. Map the subagent's
  // status onto the Run["status"] shape the child expects.
  const activeRunStatus: Run["status"] | null = useMemo(() => {
    if (activeStream === "main") return latestRun?.status ?? null;
    return subagentList.find((s) => s.id === activeStream)?.status === "running"
      ? "running"
      : "succeeded";
  }, [activeStream, subagentList, latestRun?.status]);

  // Tabs are shown only while background agents are active (see
  // `shouldShowSubagentTabs`). Logic is extracted + unit-tested in
  // lib/subagent-tabs.ts (the repo has no DOM test harness).
  const parentRunRunning = useMemo(() => runs.some((r) => r.status === "running"), [runs]);
  const showSubagentTabs = useMemo(
    () => shouldShowSubagentTabs(subagentList, parentRunRunning),
    [subagentList, parentRunRunning],
  );

  // When the strip collapses (or the active subagent disappears), fall back to
  // the Main stream so the log + composer can't be stranded on a hidden tab.
  useEffect(() => {
    const resolved = resolveActiveStream(activeStream, showSubagentTabs, subagentList);
    if (resolved !== activeStream) setActiveStream(resolved);
  }, [showSubagentTabs, subagentList, activeStream]);

  // Two separate affordances:
  //   • `canControl` — Stop button is only meaningful when there's an in-flight
  //     turn (column running/blocked). Stopping a finished run is a no-op.
  //   • `canSend`   — once the task has ever been run, the user can keep
  //     talking to it. When the session is dead (orphan-reconciled, app
  //     restarted, run cancelled, …), the backend's `spawnResumedSession`
  //     starts a fresh agent host that resumes `<claudeSessionId>` so the
  //     conversation continues from the same JSONL transcript. `task.runId`
  //     is null in that orphan-reconciled state, so we fall back to the most
  //     recent run id to identify which task → which claude session to
  //     resume. Codex has no resume mechanism; restrict to claude-code.
  const liveRunId = task.runId;
  // Reconcile against the independently-polled runs list: if the live run has
  // already resolved (succeeded/failed/cancelled/orphaned), the task isn't
  // running regardless of what `task.column` says. `task.column` is a snapshot
  // polled into the board and can briefly lag the DB; `runs` is polled here
  // (with its own error handling) so a resolved live run is the more
  // trustworthy "no longer running" signal. When the live run hasn't been
  // polled in yet (freshly started — not in `runs` yet), `liveRun` is null and
  // we fall back to trusting `task.column`, so Stop never hides on a genuinely
  // in-flight turn.
  const liveRun = liveRunId ? runs.find((r) => r.id === liveRunId) ?? null : null;
  const liveRunTerminal = !!liveRun && liveRun.status !== "running";
  const canControl = !!liveRunId
    && (task.column === "running" || task.column === "blocked")
    && !liveRunTerminal;
  // Archive gate mirrors TaskCard's `active` — running/blocked, regardless of
  // whether a live run row has been polled in yet, so Archive shows up as
  // soon as the board would call this task "active" too.
  const active = task.column === "running" || task.column === "blocked";
  // codex/gemini excluded from the fallback — see the matching comment in
  // DiffDialog.tsx for why (both technically support taskId-scoped resume,
  // but this ad-hoc affordance stays claude-only pending a product call).
  const resumableRunId = liveRunId
    ?? (kind === "claude-code" && runs.length > 0 ? runs[0]!.id : null);
  // Send is enabled whenever the task has ever been run. While a turn is
  // in flight, the backend hands the new prompt to the live agent host, which
  // queues it behind the running turn. The message folds into the active run (recorded in the
  // conversation stream, no new run row), so the task stays a single in-flight
  // run rather than stacking queued rows that could strand "running".
  // An imported session (Claude Code or OpenCode, `importedSessionOf`) can't
  // take a message until its history has finished importing — the server
  // refuses the send (`OpenCode history is still importing` for OpenCode).
  const importedSession = importedSessionOf(task);
  const held = heldFor(task);
  // An orchestrator takes a message at any time, the first one included.
  const canReach = !!resumableRunId || (chat !== null && !archived);
  const canSend = canReach && (!importedSession || importedSession.status === "ready");
  const deliver = async (body: string, opts: { typed?: boolean } = {}): ReturnType<typeof api.sendRunInput> => {
    if (chat) return { delivered: true, ...(await api.sendCrewMessage(chat.crew.id, body, opts)) };
    return api.sendRunInput(resumableRunId!, body, opts);
  };
  // While a native modal (question / plan / permission prompt) is pending,
  // the agent is blocked on it. For fx the turn is parked awaiting the ACP
  // permission reply, so a follow-up would only sit in `fxTurnQueue` behind an
  // unanswered card; the other kinds have no queue for it either. The gate is
  // kind-agnostic over the `interactions` array for them: answer via the card
  // above, or press Stop to cancel cleanly first, and Enter stashes the draft.
  // Claude is the exception (plan §7.4, owner decision 9): its host keeps a
  // message typed while a card is open in the queue, shows it as queued and
  // sends it once the card is answered (`sdkSendGate` → "card"), so Send stays
  // open for it and `claudeCardOpen` only changes the placeholder.
  const claudeCardOpen = holdingCards > 0 && kind === "claude-code";
  const modalPending = cardBlocksSend(kind, holdingCards);

  const [input, setInput] = useState("");
  const [sendRefs, setSendRefs] = useState<TaskReference[]>([]);
  // Replies written about a selected part of the conversation (`QuoteSelectionButton`), shown as cards above the box. They
  // go out in front of its text (`messageText`) and are part of the saved draft.
  const [sendReplies, setSendReplies] = useState<QuotedReply[]>([]);
  /** What the composer would send or save: the replies, then the text of the box. */
  const messageText = withReplies(sendReplies, input, sendRefs.length > 0);
  // The cards that are quoted above the box and that the agent waits on. It reads nothing until it has an answer, so
  // sending the message says no to them (`turnDown`), and they don't keep the message back.
  const talkedAbout = interactions.filter((it) => holdsTurn(it) && sendReplies.some((r) => r.card === it.id));
  const composerWaits = cardBlocksSend(kind, holdingCards - talkedAbout.length);
  // Whether a button put part of the composer's text there (a quote, a past
  // message, a saved prompt): such a message is not sent as one the person
  // typed (docs/architecture/agent-host.md, "Who typed a message"). Saved with
  // the draft (`TaskDraft.inserted`), so reopening the task keeps it; over
  // once the box is empty and holds no references (a draft saved before the
  // flag may carry references alone, migration 104). A ref: nothing renders from it. Every place that
  // sets `input` from a draft or clears it writes this too.
  const insertedTextRef = useRef(false);
  // Bumped when the marker turns on, so the debounced autosave below runs even
  // when the text did not change (a past message identical to the composer's
  // text): the saved draft must carry `inserted` before a crash can lose it.
  const [insertedRev, setInsertedRev] = useState(0);
  const noteTextInserted = useCallback(() => {
    if (insertedTextRef.current) return;
    insertedTextRef.current = true;
    setInsertedRev((n) => n + 1);
  }, []);
  const onComposerChange = useCallback((next: string) => {
    if (!next.trim() && sendRefsRef.current.length === 0) insertedTextRef.current = false;
    setInput(next);
  }, []);

  // ── Composer draft persistence ──────────────────────────────────────────
  // `RunPanelBody` is a single long-lived instance (no `key={task.id}` — see
  // the reset-on-task-switch effect above), and the parent keeps a 250ms-
  // lagged `mountedTask` for the exit animation, so seeding/flushing has to
  // be driven off `task.id` changes and an unmount effect rather than mount
  // lifecycle alone.
  //
  // Which task.id the composer was last seeded for. Guards against the 2s
  // board poll: every poll hands this component a freshly-refreshed `task`
  // object, and reseeding `input`/`sendRefs` from `task.draft` on every one
  // of those would stomp in-progress typing. Only a genuine task switch
  // reseeds.
  const seededTaskIdRef = useRef<string | null>(null);
  // The draft value last known to be persisted server-side (or null) —
  // either because we just seeded from `task.draft`, or because our own
  // autosave/flush/clear just wrote it. Used to skip redundant writes.
  const lastSavedDraftRef = useRef<TaskDraft | null>(null);
  // Pending debounce timer for the autosave effect below.
  const draftSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The task the autosave effect last ran for (see `autosaveVerdict`): the
  // pass for a task it has not seen yet is a seeding pass.
  const autosavePassTaskIdRef = useRef<string | null>(null);
  // Ref mirrors of the latest composer state + task id, read by the mount-
  // scoped flush effect's cleanup (a cleanup closes over the values from the
  // render that registered it, not the latest ones) and by the seed effect
  // when flushing the OUTGOING task before reseeding.
  const inputRef = useRef(input);
  const sendRefsRef = useRef(sendRefs);
  const sendRepliesRef = useRef(sendReplies);
  const taskIdRef = useRef(task.id);
  inputRef.current = input;
  sendRefsRef.current = sendRefs;
  sendRepliesRef.current = sendReplies;
  // True from the moment the composer is (re)seeded for the current task
  // until the user actually diverges from that baseline (see the autosave
  // effect below). While true, a fresher server draft is allowed to adopt
  // INTO the composer (stale-poll fix, code review finding #2); once false,
  // nothing may touch `input`/`sendRefs` again until the task changes —
  // typing must never be silently overwritten.
  const draftPristineRef = useRef(true);
  // Monotonic write generation. Every draft write (autosave, unmount/pagehide
  // flush, task-switch flush) stamps the generation it was issued under and
  // only advances `lastSavedDraftRef` in its `.then` if that generation is
  // still current when the response lands — so a slow/late write can never
  // clobber a newer baseline with stale data (code review finding #4).
  // send()/saveForLater() bump this *before* firing their clear so an
  // in-flight autosave PUT that resolves afterward is a no-op against
  // `lastSavedDraftRef` (it can still land on the wire after the DELETE —
  // that residual risk is accepted; the next open's fresh `getTask` +
  // pristine-adopt below will reconcile against whatever the server has).
  const draftGenRef = useRef(0);

  const cancelDraftSaveTimer = () => {
    if (draftSaveTimerRef.current) {
      clearTimeout(draftSaveTimerRef.current);
      draftSaveTimerRef.current = null;
    }
  };

  // Shared write path for every draft persistence site. Advances
  // `lastSavedDraftRef` only on success (code review finding #3 — a failed
  // write must stay retryable, not look "saved"), gated by the generation
  // guard above (finding #4).
  const writeDraft = (targetTaskId: string, next: TaskDraft | null) => {
    const gen = ++draftGenRef.current;
    const p = next ? api.setTaskDraft(targetTaskId, next) : api.clearTaskDraft(targetTaskId);
    // A dictated transcript for this task waits for the write (a late whole-
    // draft PUT would overwrite the server append — §7.4 rule 3).
    trackDraftWrite(targetTaskId, p);
    void p
      .then(() => {
        // The generation counter is shared by every task, so a write for the
        // task the panel just left (the flush on a switch) must not move the
        // baseline of the task now on screen (R-S5).
        if (
          draftWriteStillCurrent({
            writeTaskId: targetTaskId,
            currentTaskId: taskIdRef.current,
            gen,
            currentGen: draftGenRef.current,
          })
        ) {
          lastSavedDraftRef.current = next;
        }
      })
      .catch(() => {});
  };

  // A draft clear (send / save for later) is a whole-draft write too: a
  // dictated transcript for that task waits for it, like for `writeDraft`.
  // Returns the write so `trackComposerSubmit` can keep the whole send open
  // until the DELETE has answered.
  const clearDraftTracked = (targetTaskId: string): Promise<unknown> => {
    const p = api.clearTaskDraft(targetTaskId);
    trackDraftWrite(targetTaskId, p);
    void p.catch(() => {});
    return p;
  };

  // Seed (or reseed on task switch) the composer from the server-persisted
  // draft. Flushes the OUTGOING task's unsaved draft first, using the id
  // still held in `taskIdRef` from before this run updates it.
  useEffect(() => {
    const seeded = task.draft ?? null;
    // StrictMode double-invoke lockstep (code review finding #1): the app
    // runs under <StrictMode>, which invokes effect setup → cleanup → setup
    // before React flushes queued state updates. If the ref mirrors below
    // were left to update lazily (via the `inputRef.current = input` lines
    // above, which only run on the NEXT render), the StrictMode cleanup of
    // the unmount-flush effect could fire in between — observing the
    // pre-seed `inputRef` ("") against the just-set `lastSavedDraftRef`
    // (the seeded draft), which looks exactly like "the user cleared the
    // draft" and fires a spurious `clearTaskDraft` that wipes it. Writing
    // the mirrors here, synchronously and in lockstep with the state calls
    // and the baseline, closes that window.
    setInput(seeded?.text ?? "");
    setSendRefs(seeded?.references ?? []);
    setSendReplies(seeded?.replies ?? []);
    reseedDraftBaseline({
      nextTaskId: task.id,
      seeded,
      refs: {
        taskId: taskIdRef,
        seededTaskId: seededTaskIdRef,
        lastSaved: lastSavedDraftRef,
        input: inputRef,
        sendRefs: sendRefsRef,
        replies: sendRepliesRef,
        inserted: insertedTextRef,
        gen: draftGenRef,
        pristine: draftPristineRef,
      },
      writeDraft,
      cancelTimer: cancelDraftSaveTimer,
    });

    // Stale-poll seed fix (code review finding #2): `task` here is whatever
    // the last 2s board poll handed us — reopening the panel within that
    // window can seed from a draft that predates a very recent flush
    // elsewhere, and the next keystroke would then permanently overwrite the
    // newer server draft. Re-fetch the task fresh; if we're still on the
    // same task AND the user hasn't touched the composer since (pristine),
    // adopt the fresher draft. Swallow errors — the polled seed above
    // already stands as a reasonable fallback.
    const seededForTaskId = task.id;
    let cancelled = false;
    void api.getTask(task.id).then((fresh) => {
      if (cancelled) return;
      if (taskIdRef.current !== seededForTaskId) return; // switched tasks meanwhile
      if (!draftPristineRef.current) return; // user already typed — never clobber
      const freshDraft = fresh.draft ?? null;
      if (draftsEqual(freshDraft, lastSavedDraftRef.current)) return;
      setInput(freshDraft?.text ?? "");
      setSendRefs(freshDraft?.references ?? []);
      setSendReplies(freshDraft?.replies ?? []);
      inputRef.current = freshDraft?.text ?? "";
      sendRefsRef.current = freshDraft?.references ?? [];
      sendRepliesRef.current = freshDraft?.replies ?? [];
      insertedTextRef.current = freshDraft?.inserted === true;
      lastSavedDraftRef.current = freshDraft;
    }).catch(() => { /* polled seed stands */ });
    return () => { cancelled = true; };
    // Only `task.id` — deliberately NOT `task.draft` (would reseed on every
    // 2s poll refresh) or `task` itself. The pristine-adopt effect below
    // covers the "newer draft arrives via the poll" case instead, guarded by
    // `draftPristineRef` so it can never stomp in-progress typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task.id]);

  // Second half of the stale-poll fix: while still pristine, also adopt
  // `task.draft` changes that arrive via the normal 2s board poll (covers
  // the case where the one-shot `getTask` fetch above failed or hasn't
  // resolved yet). Once the user edits (pristine flips false, below),
  // nothing here may touch `input`/`sendRefs` again until the task changes.
  useEffect(() => {
    if (seededTaskIdRef.current !== task.id) return;
    if (!draftPristineRef.current) return;
    const polled = task.draft ?? null;
    if (draftsEqual(polled, lastSavedDraftRef.current)) return;
    setInput(polled?.text ?? "");
    setSendRefs(polled?.references ?? []);
    setSendReplies(polled?.replies ?? []);
    inputRef.current = polled?.text ?? "";
    sendRefsRef.current = polled?.references ?? [];
    sendRepliesRef.current = polled?.replies ?? [];
    insertedTextRef.current = polled?.inserted === true;
    lastSavedDraftRef.current = polled;
  }, [task.draft, task.id]);

  // Debounced autosave: 600ms after the composer settles, persist the
  // current text+refs if they differ from what's already saved. Errors are
  // swallowed — a failed autosave must never toast; the next keystroke (or
  // the unmount flush) naturally retries (see `writeDraft`).
  useEffect(() => {
    if (seededTaskIdRef.current !== task.id) return; // not seeded for this task yet
    const next = normalizeDraft(input, sendRefs, insertedTextRef.current, sendReplies);
    // The pass that runs in the render of a task switch sees the OUTGOING
    // task's `input` against the new task's baseline: it is not an edit and
    // must not flip an untouched composer to "edited" (R-S5), or a transcript
    // the server appended to this draft is overwritten by the local copy. The
    // seed effect's own state updates re-run this effect with the real values.
    const verdict = autosaveVerdict({
      passTaskId: autosavePassTaskIdRef.current,
      taskId: task.id,
      next,
      lastSaved: lastSavedDraftRef.current,
    });
    autosavePassTaskIdRef.current = task.id;
    if (verdict === "seeding") {
      cancelDraftSaveTimer();
      return;
    }
    // The composer has diverged from the last known-saved/seeded baseline —
    // this is a genuine user edit (typing, or a ref attached/removed), not
    // an effect re-run caused by our own seed/adopt paths (those set
    // `lastSavedDraftRef` in lockstep, so `next` already matches there).
    // Once tripped, stays false until the next task switch reseeds it.
    if (verdict === "edited") {
      draftPristineRef.current = false;
    }
    cancelDraftSaveTimer();
    draftSaveTimerRef.current = setTimeout(() => {
      draftSaveTimerRef.current = null;
      if (draftsEqual(next, lastSavedDraftRef.current)) return;
      writeDraft(task.id, next);
    }, 600);
    return cancelDraftSaveTimer;
  }, [input, sendRefs, sendReplies, insertedRev, task.id]);

  // Flush on unmount (close of the details modal, after the 250ms exit
  // animation drops `mountedTask`) — a crash or an abrupt close shouldn't
  // lose a draft the debounce hasn't gotten to yet. Mount-scoped (empty
  // deps) so the cleanup only runs once, on actual unmount, not on every
  // dependency change. Also flushes on `pagehide` (code review finding #5):
  // React effect cleanups don't run when the webview itself is torn down
  // (app quit), so `pagehide` is the only remaining hook to persist an
  // unsaved draft in that path. Same flush logic, fire-and-forget either way.
  useEffect(() => {
    const flush = () => {
      cancelDraftSaveTimer();
      const next = normalizeDraft(inputRef.current, sendRefsRef.current, insertedTextRef.current, sendRepliesRef.current);
      if (draftsEqual(next, lastSavedDraftRef.current)) return;
      writeDraft(taskIdRef.current, next);
    };
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      flush();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Voice dictation into the send box (docs/plans/agetor-whisper.md §7.4) ─
  // While this body shows a task it is that task's dictation sink (even with
  // the composer hidden): a transcript that finishes after the user left the
  // field (a task switch, the composer swapped for a read-only footer) lands
  // here when this task is showing, and otherwise goes through the
  // server's atomic draft append, which waits for the draft writes tracked in
  // `writeDraft` / `clearDraftTracked`. Both functions below are refreshed
  // every render and read through refs, so the registered sink never holds a
  // stale closure. Nothing here is per-task state: the sink is re-registered
  // for every `task.id`, and the refs it reads are re-seeded by the effect
  // above.
  const dictationAppendRef = useRef<(text: string) => void>(() => {});
  const dictationAdoptRef = useRef<(fresh: Task, text: string) => void>(() => {});
  dictationAppendRef.current = (text: string) => {
    if (!text.trim()) return;
    const next = joinDictatedText(inputRef.current, text);
    // Written synchronously, like typing: a poll that lands before the next
    // render must not see an untouched composer and overwrite the text.
    draftPristineRef.current = false;
    inputRef.current = next;
    setInput(next);
  };
  dictationAdoptRef.current = (fresh: Task, text: string) => {
    const outcome = adoptDictatedDraft(
      draftPristineRef.current,
      inputRef.current,
      text,
      fresh.draft ?? null,
    );
    if (outcome.kind === "server") {
      // The seed path: an untouched composer takes the server's draft and
      // treats it as saved, so nothing is written back.
      const draft = outcome.draft;
      setInput(draft?.text ?? "");
      setSendRefs(draft?.references ?? []);
      setSendReplies(draft?.replies ?? []);
      inputRef.current = draft?.text ?? "";
      sendRefsRef.current = draft?.references ?? [];
      sendRepliesRef.current = draft?.replies ?? [];
      insertedTextRef.current = draft?.inserted === true;
      lastSavedDraftRef.current = draft;
      return;
    }
    if (outcome.text === inputRef.current) return;
    draftPristineRef.current = false;
    inputRef.current = outcome.text;
    setInput(outcome.text);
  };
  // Registered for the whole life of the body, not only while the composer is
  // mounted: with it hidden (a background-agent tab, an archived task, a
  // pipeline footer) the body still owns `input` and the debounced autosave
  // below, so an append through the server would be overwritten by that
  // autosave. `append` touches only refs and state, never the field's DOM node.
  useEffect(() => {
    return registerTaskSink(task.id, {
      append: (text) => dictationAppendRef.current(text),
      adopt: (fresh, text) => dictationAdoptRef.current(fresh, text),
    });
  }, [task.id]);
  const dictationTaskTitleRef = useRef(task.title);
  dictationTaskTitleRef.current = task.title;
  const dictationTaskTitle = useCallback(() => dictationTaskTitleRef.current, []);
  const sendProjectWords = useMemo(
    () => runPanelProjectWords(task, sendRefs),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [task.workdir, task.branch, task.baseBranch, sendRefs],
  );
  const sendDictation = useMemo(
    () => ({ taskId: task.id, taskTitle: dictationTaskTitle, projectWords: sendProjectWords }),
    [task.id, dictationTaskTitle, sendProjectWords],
  );

  const [sending, setSending] = useState(false);
  const [sendHint, setSendHint] = useState<string | null>(null);
  // fx-only: true while a Resume click is in flight for this task's paused
  // recovery checkpoint (`pausedRecovery` below). Disables the Resume button
  // so a second click can't fire a second `resumeFxRecovery` call while the
  // first is still resolving — the server also guards this with a synchronous
  // in-flight claim, but this keeps the button honest client-side too.
  const [resumeBusy, setResumeBusy] = useState(false);
  // The `latestRun.id` this panel had at the moment Resume was clicked —
  // read by the busy-clearing effect below to detect when the runs
  // snapshot has actually caught up with the resume, rather than clearing
  // busy the instant the server call resolves. `null` once there's nothing
  // left to wait for (no run at click time, or the request itself failed).
  const resumeClickedRunIdRef = useRef<string | null>(null);
  // Resume a paused fx recovery checkpoint (see `pausedRecovery` below) —
  // continues the SAME model turn via `_meta.fx.continueRecovery` server-side,
  // no new user message. On success there's nothing else to do here: the runs
  // poll + SSE pick up the new run row, `latestRun` changes, and
  // `pausedRecovery` recomputes to `null` on its own — `runsPollKickRef` just
  // short-circuits the up-to-2s poll delay so the notice clears immediately
  // instead of lagging behind the click. A failure (e.g. fx's own
  // "No paused model response to continue" `-32602`) surfaces through the
  // same `sendHint` line every other send-path error uses, verbatim.
  //
  // Deliberately does NOT clear `resumeBusy` in a `.finally` on the request
  // itself: the server accepting the resume only means a new run row now
  // exists somewhere in the DB — it says nothing about whether THIS panel's
  // `runs`/`latestRun` state (2s poll + SSE) has observed it yet. Clearing
  // busy on request-success would re-enable the button for the ~1-2s window
  // between "server accepted" and "this panel's snapshot caught up", during
  // which `pausedRecovery` below could still be reading the OLD failed run
  // as resumable and re-offer the very checkpoint that was just consumed —
  // a second click would then race the first resume against fx's own
  // "already resumed"/"no paused response" error. So busy is left `true` on
  // success and only cleared by the effect below, once `latestRun.id` has
  // actually moved on from what it was at click time; a request failure has
  // nothing new to wait for, so it clears busy immediately instead.
  const handleResumeFxRecovery = useCallback(() => {
    // Captured before the request — see `currentTaskIdRef`'s doc comment.
    // The panel isn't remounted on task switch, so a slow `resumeFxRecovery`
    // resolving/rejecting after the user has moved to a different task must
    // not touch task B's `resumeBusy`/`sendHint`/click-tracking state.
    const sentTaskId = task.id;
    resumeClickedRunIdRef.current = latestRun?.id ?? null;
    setResumeBusy(true);
    api.resumeFxRecovery(sentTaskId)
      .then(() => {
        if (currentTaskIdRef.current !== sentTaskId) return;
        runsPollKickRef.current();
      })
      .catch((e) => {
        if (currentTaskIdRef.current !== sentTaskId) return;
        setSendHint(e instanceof Error ? e.message : String(e));
        resumeClickedRunIdRef.current = null;
        setResumeBusy(false);
      });
  }, [task.id, latestRun]);
  // Clears `resumeBusy` once the runs snapshot has observed a run identity
  // different from the one captured at click time (see the comment above) —
  // i.e. the new resumed run has actually shown up in `runs`/`latestRun`,
  // not merely that the resume request round-tripped. Paired with the
  // `task.column !== "running"` guard added to `pausedRecovery` below: that
  // guard hides the notice as soon as the column SSE event flips (usually
  // faster than the 2s runs poll), and this effect is the backstop for the
  // gap before either signal has caught up — without both, the button (or
  // the whole notice, before the column fix) could stay clickable long
  // enough for a second resume to fire against the same stale checkpoint.
  useEffect(() => {
    if (!resumeBusy) return;
    if (latestRun?.id !== resumeClickedRunIdRef.current) {
      resumeClickedRunIdRef.current = null;
      setResumeBusy(false);
    }
  }, [resumeBusy, latestRun]);
  // fx-only: true while a "Cancel" click is in flight for this task's
  // pending auto-resume timer (`pausedRecovery.autoResume` below). Unlike
  // `resumeBusy` above, cancelling doesn't spawn a new run to wait for — it
  // only clears `task.fxRecovery.autoResume` server-side — so busy is
  // simply cleared once the request settles either way (`.finally`), no
  // run-identity bookkeeping needed. `runsPollKickRef` still short-circuits
  // the up-to-2s task/runs poll so the countdown line disappears (or the
  // "cancelled" reason appears) as soon as the server has actually applied
  // it, rather than lagging behind the click.
  const [cancelAutoBusy, setCancelAutoBusy] = useState(false);
  const handleCancelFxAutoResume = useCallback(() => {
    // Captured before the request — see `currentTaskIdRef`'s doc comment.
    const sentTaskId = task.id;
    setCancelAutoBusy(true);
    api.cancelFxAutoResume(sentTaskId)
      .then(() => {
        if (currentTaskIdRef.current !== sentTaskId) return;
        runsPollKickRef.current();
      })
      .catch((e) => {
        if (currentTaskIdRef.current !== sentTaskId) return;
        setSendHint(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (currentTaskIdRef.current === sentTaskId) setCancelAutoBusy(false);
      });
  }, [task.id]);
  /** Live fx recovery notice for the bottom-pinned heartbeat slot — fx's own
   *  retry-progress line (e.g. "⚠ Rate limited · HTTP 429 · … · retrying
   *  request in 8s · attempt 5/10"), rendered directly under
   *  `RunningIndicator` while the CURRENT run is still mid-retry. It lives in
   *  that slot (not as a transcript row) because it's ephemeral, in-place
   *  progress — the same reason the heartbeat itself isn't a transcript row
   *  — and updates live as new `fx-recovery:` sentinels arrive since
   *  `recoveryByRunId` is derived from `events`. Gated on `kind === "fx"` and
   *  `activeStream === "main"` (a background-agent tab never carries fx's own
   *  retry loop — only the Main stream's turn does) same as `indicatorMode`/
   *  `holdSummary` above. `null` whenever there's nothing live: wrong kind, a
   *  subagent tab, no run currently `running`, or the latest run's newest
   *  recovery sentinel isn't `state: "active"` — `paused` gets the notice
   *  below instead, and `recovered`/`cleared`/`failed` have nothing left to
   *  show here (the persisted summary line for those transitions lives in the
   *  transcript itself, written once by the driver, not derived on every
   *  render by this memo). Ignores a `replayed: true` payload — on
   *  `session/resume` fx replays the PRIOR turn's recovery updates onto the
   *  new run before it starts making progress of its own, so a naive read
   *  would flash a stale "attempt 10/10" (or worse, a stale `paused`) as if
   *  it were live. `payload.replayed` is fx-acp.ts's own stamp, present only
   *  while replay is in flight, never on a genuinely live sentinel — so this
   *  memo simply reads as `null` (no live notice) until real progress on the
   *  resumed turn arrives. `pausedRecovery` below deliberately does NOT
   *  apply the same guard — see its comment. */
  const liveRecoveryNotice = useMemo(() => {
    if (kind !== "fx" || activeStream !== "main") return null;
    if (!latestRun || latestRun.status !== "running") return null;
    const payload = recoveryByRunId.get(latestRun.id);
    if (!payload || payload.state !== "active" || payload.replayed === true) return null;
    return fxRecoveryNoticeText(payload);
  }, [kind, activeStream, latestRun, recoveryByRunId]);
  /** Paused fx recovery notice + Resume affordance, same bottom slot as
   *  `liveRecoveryNotice` (mutually exclusive with it — a run is either
   *  `running` with an active retry or `failed` with a paused one, never
   *  both). When fx pauses a response it keeps the turn's checkpoint: the
   *  run already settled `failed` and the card is back off `running`, but the model's
   *  mid-turn checkpoint is still resumable via `POST /tasks/:id/fx-resume`
   *  as long as fx's own `requiredAction` says so (`isFxRecoveryResumable`).
   *  `latestRun.status === "failed"` alone is enough to know no newer run is
   *  in flight — `runs` is newest-first, so a failed `latestRun` IS the
   *  newest run for this task. `null` for every non-fx kind, a subagent tab,
   *  or an archived task (no mutation affordances on a frozen task — matches
   *  every other archived-gated action in this panel), or once the latest
   *  sentinel for that run no longer reads as resumable (e.g. a later
   *  `cleared` sentinel from a normal follow-up prompt consuming the
   *  checkpoint, or a terminal `failed` state / `surface_stall` action,
   *  neither of which `isFxRecoveryResumable` accepts — a failed recovery
   *  shows only the driver's persisted summary line, never a notice, Resume
   *  or the board's paused badge). The text itself (`fxRecoverySummaryLine`)
   *  is the same paused summary line the driver already persisted into the
   *  transcript at the pause transition — this is
   *  purely a live, disappearing-once-acted-on affordance layered on top,
   *  not a second source of truth for what happened.
   *
   *  `latestRun.status === "failed"` alone is stale for up to the 2s runs-
   *  poll interval after a new turn actually starts (Resume itself, or an
   *  ordinary follow-up message sent from the composer): `runs` only
   *  refreshes on that poll, so for that window `latestRun` can still be the
   *  OLD failed run with its (still-resumable) payload even though a new run
   *  is already `running` server-side — the button would stay clickable and
   *  a second click could race the in-flight turn. `task.column !== "running"`
   *  closes that window: the `column` field flips to `"running"` promptly via
   *  the column SSE event (independent of the runs poll), so it's the
   *  faster-arriving of the two signals here. The `resumeBusy`/
   *  `resumeClickedRunIdRef` bookkeeping above is the complementary backstop
   *  for a Resume click specifically (busy stays true until `latestRun.id`
   *  itself has moved on) — this column check additionally covers an
   *  ordinary new message reopening the same window.
   *
   *  Deliberately does NOT gate on `payload.replayed` the way
   *  `liveRecoveryNotice` above does: a `paused` sentinel replayed onto a
   *  resume run that itself died before making progress (e.g. the resume
   *  turn's own connection dropped) is still an accurate description of
   *  fx's checkpoint — fx never cleared it, so Resume must stay offered.
   *  `liveRecoveryNotice` hides replayed sentinels because it renders
   *  in-progress retry noise that goes stale the moment real progress
   *  resumes; `pausedRecovery` renders a terminal state that stays true
   *  until something explicit changes it (a `cleared` sentinel, or a
   *  genuinely new run). */
  // `autoResume`/`stopped` (below) are read straight off `task.fxRecovery` —
  // the server-managed schedule/counter for THIS same paused checkpoint —
  // rather than derived from the sentinel payload; the sentinel-derived
  // `isFxRecoveryResumable` gate above still decides whether the notice
  // shows at all, `task.fxRecovery` only adds the auto-resume-specific
  // detail on top once it does.
  //
  // fx 0.0.15 and later can't continue a pause, so on that version the
  // notice keeps its text but trades Resume and the auto-resume lines for a
  // "send a new message" hint. The version is the installed binary's (the
  // `/harnesses` poll), not the one that paused; unknown keeps Resume.
  const fxVersion = agents.find((a) => a.harnessId === task.agent)?.version ?? null;
  const resumeSupported = fxSupportsContinueRecovery(fxVersion);
  const pausedRecovery = useMemo(() => {
    if (kind !== "fx" || activeStream !== "main" || archived) return null;
    if (task.column === "running") return null;
    if (!latestRun || latestRun.status !== "failed") return null;
    const payload = recoveryByRunId.get(latestRun.id);
    if (!payload || !isFxRecoveryResumable(payload)) return null;
    const text = fxRecoverySummaryLine(payload) ?? fxRecoveryNoticeText(payload);
    if (!resumeSupported) return { text, busy: false, unsupportedHint: FX_RESUME_UNSUPPORTED_TEXT };
    return {
      text,
      busy: resumeBusy,
      onResume: handleResumeFxRecovery,
      autoResume: task.fxRecovery?.autoResume,
      stopped: task.fxRecovery?.autoResumeStopped,
      onCancelAuto: handleCancelFxAutoResume,
      cancelBusy: cancelAutoBusy,
    };
  }, [
    kind, activeStream, archived, task.column, latestRun, recoveryByRunId, resumeBusy,
    handleResumeFxRecovery, task.fxRecovery, handleCancelFxAutoResume, cancelAutoBusy,
    resumeSupported,
  ]);
  // Messages backlog — saved, not-yet-sent drafts for this task. Seeded from
  // the task prop and kept in sync as the 2s task poll refreshes `task.backlog`;
  // each mutation also updates this optimistically from the endpoint's returned
  // Task so the tray reacts immediately instead of waiting for the next poll.
  const [backlogItems, setBacklogItems] = useState<BacklogMessage[]>(task.backlog);
  const backlogItemsRef = useRef(backlogItems);
  backlogItemsRef.current = backlogItems;
  // Guards concurrent backlog mutations (and shares the send lock so a
  // "Send now" from the tray can't race a composer send).
  const [backlogBusy, setBacklogBusy] = useState(false);
  // Read by the ask card's unsaved-answer recovery, which runs after an await: a
  // send or Save for later in flight clears the composer when it lands, and an
  // unmounted body has no composer at all.
  const composerBusyRef = useRef(false);
  composerBusyRef.current = sending || backlogBusy;
  const bodyMountedRef = useRef(true);
  useEffect(() => {
    bodyMountedRef.current = true;
    return () => { bodyMountedRef.current = false; };
  }, []);
  useEffect(() => { setBacklogItems(task.backlog); }, [task.backlog]);
  // Cursor plans — same local-mirror-resynced-from-prop pattern as
  // `backlogItems` above: seeded from `task.plans`, kept in sync as the 2s
  // task poll refreshes it, and updated immediately from the Task returned
  // by the plan edit/approve endpoints so the dialog (and the plan card)
  // reflect an approval/edit without waiting for the next poll.
  const [plans, setPlans] = useState<TaskPlan[]>(task.plans);
  useEffect(() => { setPlans(task.plans); }, [task.plans]);
  // Which plan's modal is open, by id (not the object) — see PlanDialog's
  // doc comment for why the live plan is resolved from `plans` on every
  // render instead of being captured at open time.
  const [planDialogId, setPlanDialogId] = useState<string | null>(null);
  const openPlan = planDialogId ? plans.find((p) => p.id === planDialogId) ?? null : null;
  const onOpenPlan = useCallback((planId: string) => setPlanDialogId(planId), []);
  // Clear a `planDialogId` that no longer resolves to a plan (e.g. `plans`
  // refreshed mid-close and the id vanished) instead of leaving it set with
  // the dialog merely closed for lack of a matching `openPlan` — a stale id
  // left in state would silently reopen the dialog if it ever reappeared in
  // a later poll (e.g. an id gets reused, or the same plan comes back after
  // a transient sync gap).
  useEffect(() => {
    if (planDialogId && !plans.some((p) => p.id === planDialogId)) setPlanDialogId(null);
  }, [planDialogId, plans]);
  // The task's live git status (uncommitted changes / unpushed commits).
  // Drives the "Commit & push" action chip above the textarea via
  // `shouldOfferCommitPushForTask` (aggregate across a multi task's repos).
  // Deliberately independent of run status —
  // background agents can dirty the worktree (or add unpushed commits)
  // while the latest run is still `running`, so the chip must be able to
  // surface then too, not just after a run succeeds. `null` means unknown
  // (not yet polled, or the last poll failed) and hides the chip. A
  // polling effect keeps this in sync with the actual git state for as
  // long as the panel is mounted.
  const [gitStatus, setGitStatus] = useState<TaskGitStatus | null>(null);
  // Selected repository tab for a multi-repository task (issue #291). The
  // default is the first entry, so every existing single-repo surface below
  // keeps using the top-level fields.
  const [repoTab, setRepoTab] = useState<string | null>(null);
  // Keyed by task id, outside this long-lived component: a per-panel flag was
  // reset on a task switch, so switching away and back mid-walk re-enabled
  // the button while the first walk was still opening PRs.
  const allPrsBusy = useSyncExternalStore(subscribePrBatches, () => isPrBatchRunning(task.id));
  // `isMultiRepoTask`, never a count: a multi task left with one repository
  // (after a removal) keeps its tab, per-repo status/PR and workspace root.
  const multiRepo = isMultiRepoTask(task);
  const discoveryTask = capabilitiesTaskOf(task, kind);
  const activeRepoName = selectedRepositoryName(task, repoTab);
  const activeRepo = multiRepo
    ? ((task.repositories ?? []).find((r) => r.name === activeRepoName) ?? null)
    : null;
  // A repository removed from the task takes its tab with it: drop the stale
  // selection so the terminal cwd (which reads `repoTab`) and the header
  // follow the first remaining repository again.
  const repoNamesKey = (task.repositories ?? []).map((r) => r.name).join("\0");
  useEffect(() => {
    if (repoTab !== null && selectedRepositoryName(task, repoTab) !== repoTab) setRepoTab(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `repoNamesKey` stands in for `task.repositories`
  }, [repoTab, repoNamesKey]);
  const activeGitStatus = multiRepo
    ? (gitStatus?.repositories?.find((r) => r.name === activeRepo?.name)
      ?? gitStatus?.repositories?.[0]
      ?? null)
    : gitStatus;
  /** One repository's live status inside the batched multi-repo response. */
  const gitStatusForRepo = (name: string): TaskGitStatus | null =>
    gitStatus?.repositories?.find((r) => r.name === name) ?? null;
  // The PR the header/mergeability surfaces follow: each repository stamps
  // its own entry, so a multi task follows the selected tab's PR (task.prUrl
  // stays null by design). The status fetch also needs that repository's path
  // to resolve its provider remote.
  // A task can open several PRs (one per branch, one per repository): the
  // header follows the live-head PR, else the first (`headerPr`).
  const scopePrs = multiRepo ? (activeRepo ? taskPrsOf(activeRepo) : []) : taskPrsOf(task);
  const liveHeadNow = activeGitStatus && !activeGitStatus.ignored ? activeGitStatus.branch : null;
  const scopeTaskBranch = multiRepo ? (activeRepo?.branch ?? null) : (task.branch ?? null);
  const headerPrUrl = headerPr(scopePrs, [liveHeadNow, scopeTaskBranch])?.url ?? null;
  // A multi task's workspace only exists after its first run (issue #291).
  const openFolderUnavailable = openFolderUnavailableReason(task);
  const prStatusPath = multiRepo
    ? (activeRepo?.worktreePath ?? activeRepo?.path ?? task.workdir)
    : task.workdir;
  const [importedBranchBusy, setImportedBranchBusy] = useState(false);
  const [importedBranchError, setImportedBranchError] = useState<string | null>(null);
  const [importRetryBusy, setImportRetryBusy] = useState(false);
  const [importRetryError, setImportRetryError] = useState<string | null>(null);
  /** True after a retry response of ok, until the task prop leaves `failed`.
   *  The prop still carries the old error until the board refresh lands. */
  const [importRetryOk, setImportRetryOk] = useState(false);
  useEffect(() => {
    setImportRetryOk(false);
    // A transport abort can land after the server has already left `failed`.
    // The next status is the source of truth, so the stale error does not
    // stay on a transcript that finished.
    setImportRetryError(null);
  }, [importedSession?.status]);
  const [sendDragging, setSendDragging] = useState(false);
  // `/`-command, skill autocomplete, and saved-prompts loading for the send
  // field render through `PromptComposer`'s own `useAgentCapabilities`/
  // `useSavedPrompts` hooks — the same ones NewTaskForm/
  // CreateTaskFromIssueDialog/ResolveConflictsDialog go through, so this
  // dock can't drift from those. RunPanel calls both hooks itself (near
  // where `capture` is built below) and passes the results down via the
  // composer's `capabilities`/`savedPrompts` props, rather than letting the
  // composer's internal calls own them — the dock unmounts on every Main ↔
  // subagent tab switch and the archived-without-canSend swap, and hoisting
  // the hooks to this stable parent keeps their fetches (a disk walk of
  // MCP/skills/plugins) alive across those remounts instead of refiring
  // them every time.
  const sendRef = useRef<HTMLTextAreaElement>(null);
  // Send works on an empty box while a message is being dictated into it: the click stops the recording, and the words go in
  // before it sends (`data-dictation-submit`, docs/architecture/dictation.md).
  const dictatingMessage = useDictationSelector(
    ({ recording }) => recording.targetEl !== null && recording.targetEl === sendRef.current && recording.taskId === task.id,
  );
  // Same `requestAnimationFrame` + focus idiom as `MessageHistoryPicker`'s
  // insert-and-focus above. No caret placement needed here (unlike the picker) since we're not inserting
  // text, just moving focus into the already-composed (or empty) textarea.
  const focusComposer = useCallback(() => {
    requestAnimationFrame(() => { sendRef.current?.focus(); });
  }, []);
  // Append a quoted selection (see QuoteSelectionButton) to the composer and
  // land the caret at its end. Caret BEFORE focus — SlashAutocomplete syncs
  // its tracked caret on the native `focus` event, so focusing first would
  // read the stale pre-insert offset (same fix as ExtensionPicker's `insert`,
  // commit bcf0d07).
  const handleQuote = useCallback(
    (quoted: string) => {
      const { text, caret } = appendQuote(input, quoted);
      noteTextInserted();
      setInput(text);
      requestAnimationFrame(() => {
        const el = sendRef.current;
        if (!el) return;
        el.setSelectionRange(caret, caret);
        el.focus();
        // A textarea doesn't scroll to reveal a programmatically-set caret —
        // when the composer already overflows, the appended quote (and the
        // caret, which appendQuote always lands at the very end) sits below
        // the fold until the user scrolls. Bottom IS the caret here, so
        // pinning scrollTop to scrollHeight is exact, not approximate.
        el.scrollTop = el.scrollHeight;
      });
    },
    [input, noteTextInserted],
  );
  const handleAddReply = useCallback(
    (reply: QuotedReply) => {
      setSendReplies((prev) => [...prev, reply]);
      focusComposer();
    },
    [focusComposer],
  );
  /** There is a message box to go on in. */
  const canChatAbout = !task.pipelineId && !(archived && !canSend);
  /** "Chat about it" on a card: quotes it above the message box and goes on there. */
  const chatAbout = useCallback((card: string, quote: string) => {
    setSendReplies((prev) => (prev.some((r) => r.card === card) ? prev.map((r) => (r.card === card ? cardReply(card, quote) : r)) : [...prev, cardReply(card, quote)]));
    setPanelTab("conversation");
    setActiveStream("main");
    focusComposer();
  }, [focusComposer]);
  /** From the browser beside the panel, where the next one may be written: the message box shows it and leaves the keyboard there. */
  const addPageComment = (reply: QuotedReply) => {
    setSendReplies((prev) => [...prev, reply]);
    setPanelTab("conversation");
  };
  const handleRemoveReply = useCallback((id: string) => setSendReplies((prev) => prev.filter((r) => r.id !== id)), []);

  // Poll the task's git status every 5s for as long as the panel is
  // mounted, regardless of run status — with background agents, most of a
  // task's life is spent `running`, and the worktree can get dirty (or
  // gain unpushed commits) during that window, not just after a run
  // succeeds. The 5s cadence also lets the chip disappear if the agent (or
  // the user, from a separate terminal) commits the changes through
  // another path. The loop is sequential (each tick waits for the
  // previous git status to resolve before sleeping) so a slow `git
  // status` can't produce out-of-order setGitStatus calls.
  //
  // Deps are `[task.id]` ONLY — App.tsx polls /tasks every 2s and rebuilds
  // the task object each tick, so depending on `latestRun`/`task` fields
  // here would restart this effect (and its poll cadence) every 2s.
  //
  // The first fetch waits on `awaitStreamReady()` (declared near
  // `runsLoaded`, above) — a non-essential request like this one must not
  // compete with the new task's SSE connection in the switch burst; see the
  // subscription effect's leading comment. Deferring the loop's START this
  // way (rather than adding `streamReady` to the dependency array) keeps the
  // 5s cadence itself untouched once the loop is running, and keeps this
  // effect's deps exactly as they were.
  useEffect(() => {
    // An orchestrator's own folder is empty and no repository.
    if (inChat) return;
    let cancelled = false;
    const tick = async () => {
      await awaitStreamReady();
      if (cancelled) return;
      while (!cancelled) {
        try {
          const res = await api.getTaskGitStatus(task.id);
          if (cancelled) return;
          setGitStatus(res);
        } catch {
          if (cancelled) return;
          setGitStatus(null);
        }
        await new Promise((r) => setTimeout(r, 5000));
      }
    };
    void tick();
    return () => { cancelled = true; };
  }, [task.id]);

  // Pipeline strip (T9, docs/plans/pipelines.md D7) — resolves a step
  // task's pipeline name + step name (+ "(k/N)" progress) for the "Part of
  // pipeline …" strip rendered directly under the header, or a helper task's
  // step + persona (never painted from the cache: which step asked is only in
  // the run's history). A step task
  // (`pipelineParentId` set) doesn't carry its own pipeline name, so this
  // fetches the PARENT pipeline task via `api.getPipelineRun` and reads
  // `pipelineRun.pipelineName` plus `stepNameById`/history against the
  // parent's frozen graph snapshot. `pipelineStripCacheRef` caches only the
  // STABLE part — `pipelineName` + the frozen `graph` — keyed by parent task
  // id; it deliberately never caches a derived step name (M14: every step of
  // the same pipeline used to show whichever step name was cached first) or
  // the dynamic `history` (a run's progress keeps changing). It's a ref (not
  // React state) precisely so it survives the `[task.id]` reset effect above
  // untouched. `pipelineStrip` itself IS reset there like every other
  // per-task piece of state; this effect always re-fetches on a task switch
  // (belt and braces — the cache only fast-paths the FIRST paint of a
  // switch, from which the real fetch's result then supersedes it), and a
  // `pipeline` global event for the parent — delivered through the
  // `subscribePipelineGlobalEvents` store App.tsx feeds from its single
  // `/events` subscription, never a second event stream — evicts that
  // parent's entry outright (see the subscription right below), since a
  // Restart re-captures the frozen graph and the cached one would then be
  // wrong on the next switch. `"missing"` is the parent 404-ing (deleted out
  // from under this step) — the strip then reads as an orphan and its "Open
  // pipeline" button is disabled, since there's no run view left to open
  // (L-A10); `"error"` is any other fetch failure.
  const pipelineStripCacheRef = useRef<Map<string, { pipelineName: string; graph: PipelineGraph | null }>>(new Map());
  const [pipelineStrip, setPipelineStrip] = useState<PipelineStripInfo | "loading" | "error" | "missing" | null>(null);
  // The parent's FULL run state (`docs/plans/formatted-handoff.md` K7): the
  // formatted handoff surfaces need its frozen graph (where `next` resolves),
  // this step's history record (the Used / Not used rule, D21) and the whole
  // history (the handoff-file chip's record lookup, D18). Filled by the strip
  // fetch below (which already GETs the untrimmed run) and kept live by the
  // debounced refetch on the parent's `pipeline` events right after it. Per
  // task: reset to `null` in the `[task.id]` reset effect above. `forTaskId`
  // tags which step task the run was fetched for, so a response that lands
  // after a switch can never be read as the new task's.
  const [stepPipelineRunState, setStepPipelineRun] = useState<{ forTaskId: string; run: PipelineRunState | null; sig: string } | null>(null);
  // Both fetchers (the strip fetch, the debounced refetch) take a ticket from
  // this counter before their GET and apply a result only if no LATER-issued
  // request has already been applied — so an older response landing last
  // can never overwrite a newer run state.
  const stepRunReqSeqRef = useRef(0);
  const stepRunAppliedSeqRef = useRef(0);
  const applyStepPipelineRun = (seq: number, forTaskId: string, run: PipelineRunState | null) => {
    if (seq <= stepRunAppliedSeqRef.current) return;
    stepRunAppliedSeqRef.current = seq;
    // The debounced refetch hands back a freshly parsed run on every
    // `pipeline` event, mostly with unchanged content: keep the stored
    // object (and so the identity of everything derived from it — graph,
    // record, the handoff view context) unless the content differs.
    const sig = contentSignature(run);
    setStepPipelineRun((prev) =>
      prev !== null && prev.forTaskId === forTaskId && prev.sig === sig ? prev : { forTaskId, run, sig },
    );
  };
  const stepPipelineRun = stepPipelineRunState !== null && stepPipelineRunState.forTaskId === task.id
    ? stepPipelineRunState.run
    : null;
  useEffect(() => subscribePipelineGlobalEvents((ev) => {
    if (ev.kind === "pipeline") pipelineStripCacheRef.current.delete(ev.taskId);
  }), []);
  useEffect(() => {
    const parentId = task.pipelineParentId;
    if (!parentId) return;
    const stepId = task.pipelineStepId;
    const isHelper = task.helperOfTaskId != null;
    const buildInfo = (pipelineName: string, graph: PipelineGraph | null): PipelineStripInfo => {
      const stepName = graph && stepId ? stepNameById(graph, stepId) : (stepId ?? "this step");
      const stepTotal = graph?.steps.length ?? 0;
      let stepIndex: number | null = null;
      if (graph && stepId) {
        const pos = graph.steps.findIndex((s) => s.id === stepId);
        if (pos >= 0) stepIndex = pos + 1;
      }
      return { kind: "step", pipelineName, stepName, stepIndex, stepTotal };
    };

    const cached = pipelineStripCacheRef.current.get(parentId);
    if (cached && !isHelper) {
      // Immediate first paint from the cache — identical shape to the
      // background refetch below since `stepIndex` is derived purely from
      // the (frozen, cacheable) graph, not the ever-changing history.
      setPipelineStrip(buildInfo(cached.pipelineName, cached.graph));
    } else {
      setPipelineStrip("loading");
    }
    let cancelled = false;
    const stripTaskId = task.id;
    const runSeq = ++stepRunReqSeqRef.current;
    void (async () => {
      try {
        const { task: parentTask } = await api.getPipelineRun(parentId);
        const run = parentTask.pipelineRun ?? null;
        const graph = run?.snapshot?.graph ?? null;
        const pipelineName = run?.pipelineName || parentTask.title || "pipeline";
        pipelineStripCacheRef.current.set(parentId, { pipelineName, graph });
        if (cancelled) return;
        setPipelineStrip(isHelper ? { kind: "helper", ...helperStripNames(task, run) } : buildInfo(pipelineName, graph));
        applyStepPipelineRun(runSeq, stripTaskId, run);
      } catch (e) {
        if (cancelled) return;
        if (e instanceof ApiError && e.status === 404) {
          // The parent is gone — nothing cached is worth showing either.
          pipelineStripCacheRef.current.delete(parentId);
          setPipelineStrip("missing");
          applyStepPipelineRun(runSeq, stripTaskId, null);
          return;
        }
        if (isHelper || !cached) setPipelineStrip("error");
      }
    })();
    return () => { cancelled = true; };
  }, [task.id, task.pipelineParentId, task.pipelineStepId, task.helperOfTaskId]);

  // Keep `stepPipelineRun` live while a step task is open (K7): every
  // `pipeline` global event for this step's parent (the runner persisted —
  // a settle stamped `handoffRunId`, a step launched, a Restart re-captured
  // the graph) schedules ONE debounced (500 ms, trailing) GET of the parent's
  // run. No second event stream — the events come from App's single
  // `/events` subscription via `subscribePipelineGlobalEvents` (WKWebView's
  // ~6-connection budget). At most one request is in flight; an event that
  // lands meanwhile marks it dirty and one more GET follows once it settles,
  // so the last state is never missed. The timer is cleared and any late
  // response dropped on a task switch / unmount (the cleanup below), and the
  // `forTaskId` tag guards the setter too. The strip's own cache eviction
  // (the subscription above) is untouched.
  useEffect(() => {
    const parentId = task.pipelineParentId;
    if (!parentId) return;
    const forTaskId = task.id;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let inFlight = false;
    let dirty = false;
    const refetch = async () => {
      if (disposed) return;
      if (inFlight) {
        dirty = true;
        return;
      }
      inFlight = true;
      dirty = false;
      const seq = ++stepRunReqSeqRef.current;
      try {
        const { task: parentTask } = await api.getPipelineRun(parentId);
        if (!disposed) applyStepPipelineRun(seq, forTaskId, parentTask.pipelineRun ?? null);
      } catch {
        // A transient failure keeps the last known run; a 404 (the parent
        // deleted) is the strip's to report — the next event or task switch
        // re-derives everything.
      } finally {
        inFlight = false;
        if (dirty && !disposed) void refetch();
      }
    };
    const unsubscribe = subscribePipelineGlobalEvents((ev) => {
      if (ev.kind !== "pipeline" || ev.taskId !== parentId) return;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void refetch();
      }, 500);
    });
    return () => {
      disposed = true;
      unsubscribe();
      if (timer !== null) clearTimeout(timer);
    };
  }, [task.id, task.pipelineParentId]);

  // PR mergeability for the composer-row "Resolve Conflicts" button. `parsedPrUrl`
  // is derived once per PR-URL change (the selected repository's for a multi
  // task) and reused for both the fetch effect and the render-time gate
  // (`canOfferResolveConflicts`).
  const parsedPrUrl = useMemo(() => parsePrUrl(headerPrUrl), [headerPrUrl]);
  const [prStatus, setPrStatus] = useState<GitHubPullMergeability | null>(null);
  const [prStatusLoading, setPrStatusLoading] = useState(false);
  const [prStatusError, setPrStatusError] = useState<string | null>(null);
  // Invalidates an in-flight fetch (including a pending self-heal retry)
  // when a newer one starts — manual refresh, turn-end retrigger, or the
  // task switching to a different PR before the previous fetch settled.
  const prStatusSeqRef = useRef(0);
  // Self-heal retry budget: GitHub's `mergeable` field is null while it's
  // still computing in the background. One delayed re-poll (mirrors
  // GitHubDialog's mergeability self-heal) before giving up; reset to 0
  // whenever a fresh fetch starts (manual refresh or turn-end retrigger).
  const prStatusRetriesRef = useRef(0);
  // Holds the self-heal retry's `setTimeout` id so it can be cancelled on
  // unmount (or superseded by a fresh fetch) instead of firing later against
  // an unmounted tree — see the mount-scoped cleanup effect below.
  const prStatusRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fetchPrStatus = useCallback((path: string, number: number) => {
    const requestId = ++prStatusSeqRef.current;
    if (prStatusRetryTimerRef.current) {
      clearTimeout(prStatusRetryTimerRef.current);
      prStatusRetryTimerRef.current = null;
    }
    // Clear stale data at fetch start (not just on completion) so a task
    // switch never leaves the previous task's mergeability visible — and
    // therefore actionable via "Resolve Conflicts" — while this fetch is
    // still in flight.
    setPrStatus(null);
    setPrStatusError(null);
    setPrStatusLoading(true);
    api.getGitHubPullMergeability({ path, number })
      .then((payload) => {
        if (requestId !== prStatusSeqRef.current) return;
        setPrStatus(payload);
        if (payload.mergeable === null && !payload.merged && prStatusRetriesRef.current < 1) {
          prStatusRetriesRef.current += 1;
          prStatusRetryTimerRef.current = setTimeout(() => {
            prStatusRetryTimerRef.current = null;
            if (requestId !== prStatusSeqRef.current) return;
            fetchPrStatus(path, number);
          }, 2_500);
        }
      })
      .catch((e: unknown) => {
        if (requestId !== prStatusSeqRef.current) return;
        setPrStatus(null);
        setPrStatusError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (requestId !== prStatusSeqRef.current) return;
        setPrStatusLoading(false);
      });
  }, []);
  // Mount-scoped cleanup: drop any in-flight fetch/self-heal retry and clear
  // its timer on unmount, so a late response never calls setState on an
  // unmounted tree (RunPanelBody isn't remounted on task switch, but it *is*
  // unmounted when the run panel itself closes).
  useEffect(() => {
    return () => {
      prStatusSeqRef.current++;
      if (prStatusRetryTimerRef.current) clearTimeout(prStatusRetryTimerRef.current);
    };
  }, []);

  // Deps are `[task.id, task.prUrl]` ONLY — not `[task]` — for the same
  // reason as the git-status poll effect above: App.tsx's 2s /tasks poll
  // rebuilds the task object every tick, and depending on the whole object
  // (or on `task.workdir`, read via closure below) would refetch on every
  // poll tick instead of only on an actual task/PR change.
  //
  // The "no PR" branch clears state immediately (there's no request to
  // defer); the actual `fetchPrStatus` call waits on `awaitStreamReady()`
  // (same non-essential-fetch deferral as the git-status effect above) so it
  // doesn't compete with the new task's SSE connection in the switch burst.
  // `cancelled` guards against a task switch (or a `task.prUrl` change)
  // landing between the await and the fetch — `fetchPrStatus` itself would
  // otherwise fire for a task this effect instance no longer represents.
  useEffect(() => {
    const parsed = parsePrUrl(headerPrUrl);
    if (!parsed) {
      prStatusSeqRef.current++; // invalidate any in-flight fetch/retry
      prStatusRetriesRef.current = 0;
      setPrStatus(null);
      setPrStatusLoading(false);
      setPrStatusError(null);
      return;
    }
    let cancelled = false;
    prStatusRetriesRef.current = 0;
    void awaitStreamReady().then(() => {
      if (cancelled) return;
      fetchPrStatus(prStatusPath, parsed.number);
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task.id, headerPrUrl, prStatusPath]);

  // Re-check mergeability at turn-end: track whether the task was "running"
  // on the previous render and refetch once it transitions away from
  // "running" (succeeded, failed, blocked, …) — the agent may have pushed
  // commits that resolve, or newly introduce, a conflict. `task.runId` is
  // NOT a usable signal for this: it's never nulled on normal turn
  // completion (only the orphan-reconciliation/error paths null it — see
  // the comment at `liveRunTerminal` above), so a non-null → null transition
  // never fires in the common case. `task.column` is authoritative instead.
  const wasRunningForPrStatusRef = useRef(task.column === "running");
  useEffect(() => {
    const wasRunning = wasRunningForPrStatusRef.current;
    wasRunningForPrStatusRef.current = task.column === "running";
    if (!wasRunning || task.column === "running") return;
    const parsed = parsePrUrl(headerPrUrl);
    if (!parsed) return;
    prStatusRetriesRef.current = 0;
    fetchPrStatus(prStatusPath, parsed.number);
  }, [task.column, headerPrUrl, prStatusPath, fetchPrStatus]);

  const refreshPrStatus = () => {
    if (!parsedPrUrl) return;
    prStatusRetriesRef.current = 0;
    fetchPrStatus(prStatusPath, parsedPrUrl.number);
  };

  // The whole send, from the request to the draft DELETE, is one tracked
  // submit: a transcript that lands meanwhile waits for it and is placed after
  // the clear instead of being wiped by it (R-M2). With nothing dictated this
  // costs nothing: `sendNow` starts at once.
  // Every send of the box is this one tracked submit; a possible manager command is routed first (`interceptManagerSlash`).
  const sendTyped = (): Promise<void> => trackComposerSubmit(task.id, sendRef.current, sendNow);
  const send = (): Promise<void> => (managerSlashOf(extensions, messageText, sendRefs, null, anyServerName) === null ? sendTyped() : interceptManagerSlash());
  /** What Enter does with the text once it is known to be a message: the latest render's state decides. */
  const deliverTypedRef = useRef<(ownRun: OwnCommandRun | null) => void>(() => {});
  deliverTypedRef.current = (ownRun) => {
    const action = composerEnterAction({ manager: null, canSend, modalPending: composerWaits, archived });
    if (action === "send") {
      // A command of the task's own runs where the manager would have opened: said, not asked (owner decision).
      if (ownRun) toast.info(ownRun.own);
      void sendTyped();
    } else if (action === "save") void saveForLater();
  };
  // Held while the command list is read for one message, so a second press does not act twice. Kept by task
  // (`holdSlashRouting`): a read still under way for the task shown before holds nothing of this one, and still holds its own
  // when that one is shown again.
  const routingSlashRef = useRef(new Set<string>());
  const [, redrawRouting] = useReducer((n: number) => n + 1, 0);
  const routingSlash = routingSlashRef.current.has(task.id);
  /** Holds the box and the saved messages of the task shown, which say so meanwhile. Null when they are held already. */
  const holdRouting = (): (() => void) | null => {
    const release = holdSlashRouting(routingSlashRef.current, task.id);
    if (release === null) return null;
    redrawRouting();
    return () => {
      release();
      redrawRouting();
    };
  };
  // Whether the panel is still open on a task: what was read for a press of that task has nowhere to land otherwise.
  const showsTask = (taskId: string): boolean => mountedRef.current && currentTaskIdRef.current === taskId;
  // A message on its way, or being saved: the latest render's, for what lands after a read.
  const busyRef = useRef(false);
  busyRef.current = sending || backlogBusy;
  /**
   * The task's own commands, read now for the message `text` (`routeManagerSlash`). Null also when the commands of one of the
   * task's repositories could not be read and no other one has the message's command: it may be that one's.
   */
  const readOwnCommands = (text: string) => async (signal: AbortSignal): Promise<readonly AvailableCommand[] | null> => {
    const targets = (multiScopesOrNull(multiRepoScopes) ?? [fileScope]).filter((sc) => !!sc.dir?.trim());
    const read = await discoverAgentCapabilities(task.agent, targets, { task: discoveryTask, isCurrent: () => !signal.aborted, signal });
    if (read === null || (read.partial && !ownCommandNames(read.commands).has(/^\S*/.exec(text.trim())![0]))) return null;
    return read.commands;
  };
  // The names of the task's servers, as last read for a message (`readServerNames`): what the Send button, the saved messages
  // and the earlier turns show they would do with a connector's name. Kept with the task it was read for, so another task's
  // list is never used (`shownServerNames`), and with the extensions' version it was asked at: once they change it is as if none
  // was read, and the next press reads the list again.
  const [knownServers, setKnownServers] = useState<{ taskId: string; names: readonly string[]; version: number } | null>(null);
  const extVersion = useClaudeExtVersion();
  const shownKnownServers = useMemo(
    () => shownServerNames(knownServers?.version === extVersion ? knownServers : null, task.id),
    [knownServers, extVersion, task.id],
  );
  /** The names of the task's servers and connectors, read now (`routeManagerSlash`). Null for a session started without MCP servers: its list has no connector to name. */
  const readServerNames = async (signal: AbortSignal): Promise<readonly string[] | null> => {
    const taskId = task.id;
    const { version } = getClaudeExtState();
    const { servers, strict } = await api.listClaudeExtServers({ task: taskId }, { signal });
    if (strict !== null) return null;
    const names = servers.map((s) => s.name);
    // A list that comes after a switch, or after the press gave it up, would take the place of the shown task's.
    if (showsTask(taskId) && !signal.aborted) setKnownServers({ taskId, names, version });
    return names;
  };

  // `/mcp`, `/plugin` and the like open the extensions manager on a Claude
  // task: Claude itself answers that they are not available here. Nothing is
  // sent and nothing is saved, so none of the gates of a send apply; the box is
  // emptied the way a delivered send empties it, saved draft included. A
  // command of the person's own with that name is sent instead, and the text
  // stays in the box until it is known which it is.
  const interceptManagerSlash = async (): Promise<void> => {
    if (sending || backlogBusy) return;
    const text = input;
    const refs = sendRefs;
    const taskId = task.id;
    const release = holdRouting();
    if (release === null) return;
    let target: SlashRoute;
    try {
      target = await routeManagerSlash(extensions, text, refs, readOwnCommands(text), readServerNames);
    } finally {
      release();
    }
    if (!showsTask(taskId)) return;
    // Only what was pressed is acted on: the same text, still without a file (a line with a file is a message), and not a text
    // that is being sent or saved by now.
    if (inputRef.current !== text || sendRefsRef.current.length > 0 || sendRepliesRef.current.length > 0 || busyRef.current) {
      // An emptied box went somewhere by another button: there is nothing to try again.
      if (inputRef.current.trim() || sendRefsRef.current.length > 0 || sendRepliesRef.current.length > 0) setSendHint(NOT_DONE_HINT);
      return;
    }
    if (target === "wait") {
      setSendHint(ACCOUNTS_LOADING_HINT);
      return;
    }
    if (target === null || isOwnCommandRun(target)) {
      deliverTypedRef.current(target);
      return;
    }
    if (isUnreadList(target)) {
      openManager(target.unread, sendRef.current);
      setSendHint(LISTS_UNREAD_HINT);
      return;
    }
    // Back to the box, not to the Send button, which is disabled once the box is empty.
    openManager(target, sendRef.current);
    void trackComposerSubmit(taskId, sendRef.current, async (clears) => {
      onComposerChange("");
      setSendHint(null);
      cancelDraftSaveTimer();
      draftGenRef.current++;
      lastSavedDraftRef.current = null;
      draftPristineRef.current = false;
      clears.push(clearDraftTracked(taskId));
    });
  };
  useEffect(() => {
    if (extensions !== "loading") setSendHint((hint) => (hint === ACCOUNTS_LOADING_HINT ? null : hint));
  }, [extensions]);
  /** Empties the box of a message that went. A file or a reply added while it was on its way did not go with it, and stays. */
  const emptyComposer = (sent: readonly TaskReference[], sentReplies: readonly QuotedReply[]): void => {
    const gone = new Set(sent.map((r) => r.path));
    const kept = sendRefsRef.current.filter((r) => !gone.has(r.path));
    sendRefsRef.current = kept;
    onComposerChange("");
    setSendRefs(kept);
    const goneReplies = new Set(sentReplies.map((r) => r.id));
    const keptReplies = sendRepliesRef.current.filter((r) => !goneReplies.has(r.id));
    sendRepliesRef.current = keptReplies;
    setSendReplies(keptReplies);
  };
  const sendNow = async (clears: Promise<unknown>[]) => {
    const line = messageText.trim();
    if (!line && !sendRefs.length) return;
    if (!canReach) return;
    // Never deliver while a native modal is up: claude is blocked on it, so
    // the message would not reach the agent until the modal is answered (and
    // the run would hang "working"). The Send button is
    // already disabled here, but the textarea now stays typable while a prompt
    // is pending — so you can stash a draft — which means Enter can reach this
    // function. Guard it at the source rather than relying on the field.
    if (composerWaits) return;
    // Don't fire a send while a backlog op (e.g. Save-for-later stashing this
    // same text) is mid-flight — otherwise a fast Enter could both send and
    // save the same message.
    if (sending || backlogBusy) return;
    // Captured before the first await — see `currentTaskIdRef`'s doc comment.
    // The panel isn't remounted on task switch, so a slow `sendRunInput` (or
    // its follow-up `listRuns`/`getTask` refresh) resolving after the user
    // has moved on to a different task must not write task A's response into
    // task B's composer/transcript state.
    const sentTaskId = task.id;
    setSending(true);
    setSendHint(null);
    const body = appendReferences(line, [...sendRefs, ...replyPictures(sendReplies)]);
    const sayNo = async () => {
      for (const it of talkedAbout) {
        await turnDown(it);
        if (currentTaskIdRef.current === sentTaskId) dismissInteraction(it.id);
      }
    };
    // Claude's host keeps a message while a card is open, so there it goes first and is next when the turn ends. The others take none until then.
    const queuesFirst = kind === "claude-code";
    try {
      if (!queuesFirst) await sayNo();
      const res = await deliver(body, { typed: !insertedTextRef.current && sendReplies.length === 0 });
      if (res.delivered) {
        if (currentTaskIdRef.current === sentTaskId) {
          emptyComposer(sendRefs, sendReplies);
        }
        if (queuesFirst) {
          await sayNo().catch((e: unknown) => {
            if (currentTaskIdRef.current === sentTaskId) setSendHint(`Your message waits until you answer the request: ${e instanceof Error ? e.message : String(e)}`);
          });
        }
        // The composer is now empty — clear the persisted draft so it can't
        // resurrect on next open. Cancel any pending autosave first, then
        // bump the write generation *before* firing the clear so an
        // in-flight autosave PUT that resolves afterward can't win the race
        // and clobber `lastSavedDraftRef` back to the just-sent text (code
        // review finding #4). Also drop pristine: the composer was just
        // consumed, so nothing should reseed it from a stale poll that still
        // shows the pre-clear draft (finding #2's adopt effects check this).
        // These refs track THIS panel's currently-displayed task's draft, so
        // they must only be touched when the panel hasn't moved on.
        if (currentTaskIdRef.current === sentTaskId) {
          cancelDraftSaveTimer();
          draftGenRef.current++;
          lastSavedDraftRef.current = null;
          draftPristineRef.current = false;
        }
        // Task A's persisted draft is cleared regardless of whether the panel
        // has since switched away — the message was sent, so A's stashed
        // draft should go either way. `sentTaskId` (not the possibly-stale
        // `task.id` closure) is what was actually sent to.
        clears.push(clearDraftTracked(sentTaskId));
        // Drop the frozen JSONL snapshot — the auto-rebuild effect set
        // it from the last finished run, and the live SSE stream now
        // carries the new turn's events. Without this, the display
        // stays pinned on the pre-send transcript and the user's own
        // message never appears.
        if (currentTaskIdRef.current === sentTaskId) {
          clearRebuilt();
          setRebuildNote(null);
        }
        // Refresh the runs list right away so the new run row appears
        // immediately, rather than waiting up to 2s for the next poll.
        void api.listRuns(sentTaskId).then((list) => {
          if (currentTaskIdRef.current !== sentTaskId) return;
          setRuns((prev) => reconcileById(prev, list, (r) => r.id));
        }).catch(() => {});
        // Pin the view to the newest content the moment the message is
        // accepted — the user's own message lands first, followed by
        // streamed assistant chunks. The unified task-level stream picks
        // up the new turn's events automatically; no run-switching needed.
        // Flip nearBottom so the streamed chunks that follow keep auto-
        // scrolling until the user manually scrolls up again.
        if (currentTaskIdRef.current === sentTaskId) {
          nearBottomRef.current = true;
          requestAnimationFrame(() => {
            if (currentTaskIdRef.current !== sentTaskId) return;
            logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
          });
        }
      } else if (currentTaskIdRef.current === sentTaskId) {
        setSendHint(res.reason);
      }
    } catch (e) {
      if (currentTaskIdRef.current === sentTaskId) {
        setSendHint(e instanceof Error ? e.message : String(e));
      }
    } finally {
      // Do not clear task B's `sending` flag from task A's `finally` — if the
      // panel has moved on, the reset effect already cleared it for B (or B
      // has its own send in flight that owns it).
      if (currentTaskIdRef.current === sentTaskId) setSending(false);
    }
  };

  const stop = async () => {
    if (!liveRunId) return;
    try { await api.cancelRun(liveRunId); } catch { /* surfaced via log */ }
  };

  // Park the current composer content on the backlog instead of sending it —
  // "a message that came to mind but isn't ready to send yet." Consumes the
  // composer (text + refs) exactly like `send()` does, so the two actions feel
  // symmetric. Available in every state the composer renders — including before
  // the task's first run and while a prompt is pending. Those are exactly the
  // moments you can't send but most want to jot something down, so the textarea
  // stays typable there and only *sending* is gated (see `send()`).
  // Tracked like `send` (R-M2): the stash, the clear and the draft DELETE are
  // one submit a dictated transcript waits for.
  const saveForLater = (): Promise<void> => trackComposerSubmit(task.id, sendRef.current, saveForLaterNow);
  const saveForLaterNow = async (clears: Promise<unknown>[]) => {
    const text = messageText.trim();
    if (!text && !sendRefs.length) return;
    // Captured before the first await — see `currentTaskIdRef`'s doc comment.
    const sentTaskId = task.id;
    setBacklogBusy(true);
    setSendHint(null);
    try {
      const updated = await api.addBacklogItem(sentTaskId, { text, references: [...sendRefs, ...replyPictures(sendReplies)] });
      if (currentTaskIdRef.current === sentTaskId) {
        setBacklogItems(updated.backlog);
        emptyComposer(sendRefs, sendReplies);
        // Stashed into the backlog — clear the draft slot so it doesn't also
        // resurrect in the composer on next open. Cancel any pending autosave
        // first, then bump the write generation before firing the clear so an
        // in-flight autosave PUT can't win the race and resurrect the
        // just-stashed text (code review finding #4), and drop pristine so a
        // stale poll can't reseed it either (finding #2).
        cancelDraftSaveTimer();
        draftGenRef.current++;
        lastSavedDraftRef.current = null;
        draftPristineRef.current = false;
      }
      clears.push(clearDraftTracked(sentTaskId));
    } catch (e) {
      if (currentTaskIdRef.current === sentTaskId) {
        setSendHint(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (currentTaskIdRef.current === sentTaskId) setBacklogBusy(false);
    }
  };

  // Send a saved draft to the agent, then consume it from the backlog. Reuses
  // the exact `sendRunInput` plumbing (and success side-effects) as the
  // composer's `send()` so a backlog send is indistinguishable from a typed
  // one — same run row, streamed events, scroll-to-bottom. Only removes the
  // item once the send is actually accepted.
  const sendBacklogItem = async (item: BacklogMessage, routed = false, ownRun: OwnCommandRun | null = null): Promise<void> => {
    // A saved manager command is not for Claude either: it opens the manager and is used up. One of the person's own commands
    // with that name is sent like any other message; the item stays until it is known which it is.
    const candidate = routed ? null : managerSlashOf(extensions, item.text, item.references, null, anyServerName);
    if (candidate === "wait") {
      setSendHint(ACCOUNTS_LOADING_HINT);
      return;
    }
    if (candidate && !sending && !backlogBusy) {
      const routedTaskId = task.id;
      const release = holdRouting();
      if (release === null) return;
      let manager: SlashRoute;
      try {
        manager = await routeManagerSlash(extensions, item.text, item.references, readOwnCommands(item.text), readServerNames);
      } finally {
        release();
      }
      if (!showsTask(routedTaskId)) return;
      // Only the message that was pressed, as it was: one changed or deleted meanwhile (here, or by the CLI) is not used up.
      const now = backlogItemsRef.current.find((m) => m.id === item.id);
      if (now === undefined || appendReferences(now.text, now.references) !== appendReferences(item.text, item.references) || busyRef.current) {
        setSendHint(NOT_DONE_HINT);
        return;
      }
      if (isUnreadList(manager)) {
        openManager(manager.unread);
        setSendHint(LISTS_UNREAD_HINT);
        return;
      }
      if (manager !== null && manager !== "wait" && !isOwnCommandRun(manager)) {
        openManager(manager);
        await removeBacklogItem(item.id);
        return;
      }
      // Sent as a message: the latest state decides whether it can be, as a press after the read would.
      return sendBacklogItemRef.current(item, true, isOwnCommandRun(manager) ? manager : null);
    }
    if (!canReach || sending || backlogBusy || modalPending) return;
    if (ownRun) toast.info(ownRun.own);
    // Captured before the first await — see `currentTaskIdRef`'s doc comment.
    const sentTaskId = task.id;
    setSending(true);
    setBacklogBusy(true);
    setSendHint(null);
    const body = appendReferences(item.text, item.references);
    try {
      const res = await deliver(body);
      if (res.delivered) {
        try {
          const updated = await api.deleteBacklogItem(sentTaskId, item.id);
          if (currentTaskIdRef.current === sentTaskId) setBacklogItems(updated.backlog);
        } catch {
          // The send landed; if the consume call fails, drop it locally so the
          // user doesn't accidentally resend. The next task poll reconciles.
          if (currentTaskIdRef.current === sentTaskId) {
            setBacklogItems((prev) => prev.filter((m) => m.id !== item.id));
          }
        }
        if (currentTaskIdRef.current === sentTaskId) {
          clearRebuilt();
          setRebuildNote(null);
        }
        // No optimistic git-status touch here (main's #94 dropped that): the
        // git-status polling effect keeps `gitStatus` current on its own.
        void api.listRuns(sentTaskId).then((list) => {
          if (currentTaskIdRef.current !== sentTaskId) return;
          setRuns((prev) => reconcileById(prev, list, (r) => r.id));
        }).catch(() => {});
        if (currentTaskIdRef.current === sentTaskId) {
          nearBottomRef.current = true;
          requestAnimationFrame(() => {
            if (currentTaskIdRef.current !== sentTaskId) return;
            logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
          });
        }
      } else if (currentTaskIdRef.current === sentTaskId) {
        setSendHint(res.reason);
      }
    } catch (e) {
      if (currentTaskIdRef.current === sentTaskId) {
        setSendHint(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (currentTaskIdRef.current === sentTaskId) {
        setSending(false);
        setBacklogBusy(false);
      }
    }
  };

  const sendBacklogItemRef = useRef(sendBacklogItem);
  sendBacklogItemRef.current = sendBacklogItem;

  const editBacklogItem = async (
    itemId: string,
    patch: { text?: string; references?: TaskReference[] },
  ) => {
    // Captured before the first await — see `currentTaskIdRef`'s doc comment.
    const sentTaskId = task.id;
    setBacklogBusy(true);
    setSendHint(null);
    try {
      const updated = await api.updateBacklogItem(sentTaskId, itemId, patch);
      if (currentTaskIdRef.current === sentTaskId) setBacklogItems(updated.backlog);
    } catch (e) {
      if (currentTaskIdRef.current === sentTaskId) {
        setSendHint(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (currentTaskIdRef.current === sentTaskId) setBacklogBusy(false);
    }
  };

  const removeBacklogItem = async (itemId: string) => {
    // Captured before the first await — see `currentTaskIdRef`'s doc comment.
    const sentTaskId = task.id;
    setBacklogBusy(true);
    setSendHint(null);
    const prev = backlogItemsRef.current;
    setBacklogItems((p) => p.filter((m) => m.id !== itemId)); // optimistic
    try {
      const updated = await api.deleteBacklogItem(sentTaskId, itemId);
      if (currentTaskIdRef.current === sentTaskId) setBacklogItems(updated.backlog);
    } catch (e) {
      if (currentTaskIdRef.current === sentTaskId) {
        setBacklogItems(prev); // roll back
        setSendHint(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (currentTaskIdRef.current === sentTaskId) setBacklogBusy(false);
    }
  };

  // Move a draft up (dir -1) or down (dir +1) one slot and persist the new
  // order. Optimistic: reorders locally first, then confirms from the server's
  // returned Task.
  const moveBacklogItem = async (itemId: string, dir: -1 | 1) => {
    const idx = backlogItems.findIndex((m) => m.id === itemId);
    const to = idx + dir;
    if (idx < 0 || to < 0 || to >= backlogItems.length) return;
    // Captured before the first await — see `currentTaskIdRef`'s doc comment.
    const sentTaskId = task.id;
    const next = [...backlogItems];
    const [moved] = next.splice(idx, 1);
    next.splice(to, 0, moved!);
    setBacklogItems(next);
    setBacklogBusy(true);
    setSendHint(null);
    try {
      const updated = await api.reorderBacklog(sentTaskId, next.map((m) => m.id));
      if (currentTaskIdRef.current === sentTaskId) setBacklogItems(updated.backlog);
    } catch (e) {
      if (currentTaskIdRef.current === sentTaskId) {
        setSendHint(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (currentTaskIdRef.current === sentTaskId) setBacklogBusy(false);
    }
  };

  // One-click follow-up: ask the agent to commit & push the changes it just
  // made. Reuses the same `sendRunInput` plumbing as a typed message so the
  // resulting turn shows up as a normal run row with streamed events.
  const sendCommitPush = async () => {
    // Nomenclature-aware: the commit subject is prefixed with the task's branch
    // prefix and the push hint names the real branch. Shared with the CLI's
    // `agetor commit` / dashboard `c` so every surface sends the same text.
    await sendAside(commitPushPrompt(task));
  };

  // "Send now" of the reply box: the reply goes out on its own. Part of it is
  // the agent's words, so it is not marked as typed (the default of
  // `sendRunInput`).
  const sendReplyNow = async (reply: QuotedReply): Promise<boolean> => (modalPending || backlogBusy ? false : sendAside(appendReferences(withReplies([reply], ""), replyPictures([reply]))));

  useOfferMessageTarget(browserOwnerKey(chat ? { kind: "crew", id: chat.crew.id } : browserOwnerOf(task)), {
    to: task.id,
    blocked: task.pipelineId ? "Open the step whose agent should get the comment" : archived && !canSend ? "This task is archived" : null,
    canSendNow: canSend && !modalPending,
    disabled: sending || backlogBusy,
    projectWords: sendProjectWords,
    add: addPageComment,
    chatAbout,
    send: sendReplyNow,
  });

  // Send `message` beside the composer, and answer whether it went.
  // Intentionally leaves `input` / `sendRefs` / `sendReplies` alone — a side
  // action shouldn't discard text the user has typed for the next turn.
  // `send()` clears those because it consumed them.
  const sendAside = async (message: string): Promise<boolean> => {
    if (!canSend || sending) return false;
    let delivered = false;
    // Captured before the first await — see `currentTaskIdRef`'s doc comment.
    const sentTaskId = task.id;
    // A comment on a page can come here after another task was opened: its box is not this one's.
    if (currentTaskIdRef.current === sentTaskId) {
      setSending(true);
      setSendHint(null);
    }
    try {
      const res = await deliver(message);
      delivered = res.delivered;
      if (res.delivered) {
        if (currentTaskIdRef.current === sentTaskId) {
          clearRebuilt();
          setRebuildNote(null);
        }
        void api.listRuns(sentTaskId).then((list) => {
          if (currentTaskIdRef.current !== sentTaskId) return;
          setRuns((prev) => reconcileById(prev, list, (r) => r.id));
        }).catch(() => {});
        if (currentTaskIdRef.current === sentTaskId) {
          nearBottomRef.current = true;
          requestAnimationFrame(() => {
            if (currentTaskIdRef.current !== sentTaskId) return;
            logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
          });
        }
      } else if (currentTaskIdRef.current === sentTaskId) {
        setSendHint(res.reason);
      }
    } catch (e) {
      if (currentTaskIdRef.current === sentTaskId) {
        setSendHint(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (currentTaskIdRef.current === sentTaskId) setSending(false);
    }
    return delivered;
  };

  // One-click follow-up: ask the agent to merge the base branch and resolve
  // the conflicts blocking this task's PR. Reuses the same `sendRunInput`
  // plumbing as `sendCommitPush`. `resolvingConflicts` is its own in-flight
  // flag (rather than reusing `sending`) so the button's own disabled state
  // and "Sent to agent" confirmation don't get tangled up with the composer's.
  const [resolvingConflicts, setResolvingConflicts] = useState(false);
  // The "Sent to agent" confirmation belongs to the repository tab it was
  // sent from (a multi task has one PR per repository): switching tabs must
  // not show it, or lock out, another repository's Resolve Conflicts. Null
  // when nothing was sent; reset on task switch.
  const [resolveConflictsSentKey, setResolveConflictsSentKey] = useState<string | null>(null);
  // Offer survives `!canSend` (e.g. an orphan-reconciled run) — the button
  // then renders disabled with its "start the task" tooltip instead of
  // vanishing from the row.
  const showResolveConflicts = !archived && canOfferResolveConflicts(parsedPrUrl, prStatus);
  // Head branch a "Create PR" would open from — agetor's worktree branch, or
  // the workdir's live non-default branch for an isolation:"none" task. `null`
  // means "nothing sensible to PR from", which is also the chip's gate.
  // ── Create all PRs ──────────────────────────────────────────────────────
  //
  // The button opens a confirm list (`CreatePrsDialog`): one row per pull
  // request, each with the title and description the agent proposed for THAT
  // (repository, head), and a base chosen by `chooseBase`
  // (docs/architecture/multi-repo-tasks.md). Nothing is created until the user
  // confirms. The gate parses proposals only while the task is idle, memoized on
  // the event list, and reads each repository's forge identity from a module
  // cache so a render is never a network call.
  const [createPrsOpen, setCreatePrsOpen] = useState(false);
  const [chipBusy, setChipBusy] = useState(false);
  const [prMenu, setPrMenu] = useState<{ x: number; y: number } | null>(null);
  const identityVersion = useSyncExternalStore(subscribeProviderInfo, providerInfoVersion);
  const prRepos = useMemo(
    () => planReposForTask(task, gitStatus).map((r) => ({ ...r, identity: cachedProviderIdentity(r.projectPath) })),
    // `task` carries every field `planReposForTask` reads; `identityVersion` re-reads the cache.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [task, gitStatus, identityVersion],
  );
  const prRepoPathsKey = prRepos.map((r) => r.projectPath).join("\0");
  // `gitStatus` re-polls every few seconds, which is the revalidation tick: a
  // fresh entry makes `loadProviderIdentity` a no-op, an expired one refetches
  // while `cachedProviderIdentity` keeps serving the stale identity.
  useEffect(() => {
    for (const path of prRepoPathsKey.split("\0")) if (path) void loadProviderIdentity(path);
  }, [prRepoPathsKey, gitStatus]);
  const proposalsIdle = task.column !== "running";
  const runProposals = useMemo<readonly RunProposal[]>(
    () => (proposalsIdle ? collectRunProposals(events) : []),
    [events, proposalsIdle],
  );
  const proposalHeads = useMemo(
    () => proposalHeadsNeedingPr({ taskId: task.id, repos: prRepos, proposals: runProposals, multi: multiRepo }),
    // `allPrsBusy` flips when a walk ends, which is when the session's opened heads change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [task.id, prRepos, runProposals, multiRepo, allPrsBusy],
  );
  const liveHeadsNeedingPr = prRepos.filter((r) => r.liveHead !== null && !headHasPr(task.id, r, r.liveHead));
  // A multi task: any repository without a PR on its live head, or a proposal
  // for another branch. A single-repo task has no per-repository gap to fill, so
  // the button only appears once two or more branches could open a PR.
  // Hidden until the first git status lands: without it every live head reads
  // "not pushed yet", and the confirm list would open on that.
  const showCreateAllPrs = gitStatus === null
    ? false
    : multiRepo
    ? liveHeadsNeedingPr.length > 0 || proposalHeads.length > 0
    : new Set([...liveHeadsNeedingPr.map((r) => r.liveHead!), ...proposalHeads.map((h) => h.head)]).size >= 2;
  const onPrsStamped = useCallback(
    async (taskId: string) => {
      // Pull the stamped PRs now rather than waiting for the board poll, so the
      // header link and the button's gate update at once. `onTaskFieldsChanged`
      // merges by id, so it is safe after a task switch.
      try {
        const fresh = await api.getTask(taskId);
        onTaskFieldsChanged?.(taskId, { prs: fresh.prs, prUrl: fresh.prUrl, repositories: fresh.repositories });
      } catch {
        // The 2 s poll reconciles.
      }
    },
    [onTaskFieldsChanged],
  );
  /** Open a PR page in the app when the URL names a PR, else in the browser. */
  const viewPr = (url: string) => {
    if (parsePullNumber(url) != null) {
      onViewPullRequest({
        projectPath: multiRepo ? (activeRepo?.worktreePath ?? activeRepo?.path ?? task.workdir) : task.workdir,
        prUrl: url,
      });
    } else {
      openLink(url);
    }
  };
  // The header PR menu's items are built once per set of PRs: `ContextMenu`
  // re-places itself and re-focuses its first item whenever `items` changes
  // identity, so a fresh array every render (SSE flush, board poll) would yank
  // focus. The select handler reads the latest `viewPr` through a ref.
  const viewPrRef = useRef(viewPr);
  viewPrRef.current = viewPr;
  const scopePrsKey = scopePrs.map((p) => `${p.url}\0${p.head ?? ""}\0${p.base ?? ""}`).join("\n");
  const prMenuItems = useMemo(
    () =>
      scopePrs.map((p, n) => ({
        id: `pr-${n}`,
        label: p.head ? `View PR: ${p.head}${p.base ? ` → ${p.base}` : ""}` : "View pull request",
        icon: GitPullRequest,
        onSelect: () => viewPrRef.current(p.url),
      })),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `scopePrsKey` stands in for `scopePrs`
    [scopePrsKey],
  );

  const prHead = multiRepo
    ? (activeRepo ? repositoryPrHead(activeRepo, activeGitStatus) : null)
    : prHeadBranch(task.branch ?? null, gitStatus, task.branchSource);
  // The branch agetor created for the SELECTED repository (single: the task's
  // own). Live checkout vs that branch, read from the 5 s git-status poll —
  // for a multi task `repositories[].checkoutBranch` is only the last-seen
  // recorded value, so the banner must compare against the live branch the
  // same way the single-repository path does. Drift is tolerated, never
  // corrected — the header and details say where it is.
  // The single "Create PR" chip: plan the live head only (the same attribution
  // and base choice as Create all PRs), then open the composer prefilled with
  // that row's title, description and base. A failed plan opens it unprefilled.
  const openCreatePrChip = async () => {
    const head = prHead;
    if (!head || chipBusy) return;
    const taskId = task.id;
    const projectPath = multiRepo
      ? (activeRepo?.worktreePath ?? activeRepo?.path ?? task.workdir)
      : task.workdir;
    setChipBusy(true);
    let title = "";
    let body = "";
    let base: string | undefined;
    try {
      const rows = await buildPrPlan(
        {
          taskId,
          repos: prRepos.filter((r) => !multiRepo || r.name === activeRepo?.name),
          events,
          rootTitle: task.title,
          issueUrl: task.issueUrl ?? null,
          multi: multiRepo,
          liveHeadOnly: true,
        },
        { providerInfo: loadProviderIdentity, pullTargets: (q) => api.getPullTargets(q) },
      );
      const row = rows.find((r) => r.isLiveHead && r.head === head);
      if (row) {
        title = row.hasProposal ? row.title : "";
        body = row.body;
        if (row.base && !row.baseError) base = row.base;
      }
    } catch {
      // The composer still opens; it fetches its own defaults.
    } finally {
      if (currentTaskIdRef.current === taskId) setChipBusy(false);
    }
    if (currentTaskIdRef.current !== taskId) return;
    onOpenPullRequest({ projectPath, head, title, body, taskId, ...(base ? { base } : {}) });
  };
  const activeTaskBranch = multiRepo ? (activeRepo?.branch ?? null) : (task.branch ?? null);
  const activeBranchSource = multiRepo ? (activeRepo?.branchSource ?? "created") : task.branchSource;
  // Until the worktree exists (a task that waits in line), git answers for the user's own folder.
  const hasWorktree = !!(multiRepo ? activeRepo : task)?.worktreePath;
  const branchDrift = driftOf(activeTaskBranch, hasWorktree && !activeGitStatus?.ignored ? activeGitStatus?.branch : null);
  // Claude-only: an OpenCode import carries no transcript branch, so the
  // "Switch to <branch>" banner never shows for one.
  const importedGitBranch = importedSession?.kind === "claude-code" ? (task.importedClaude?.gitBranch ?? null) : null;
  const folderBranch = activeGitStatus && !activeGitStatus.ignored ? activeGitStatus.branch : null;
  // The import-time branch is only a hint until the session continues here.
  // After an Agetor turn the folder's branch is whatever that turn left, so
  // the banner would keep naming a branch the session has moved past.
  const continuedInAgetor = runs.some((r) => r.origin !== "imported");
  const importedBranchMismatch = runsLoaded
    && !continuedInAgetor
    && !!importedGitBranch
    && !!folderBranch
    && importedGitBranch !== folderBranch;
  const resolveConflictsSentTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resolveConflictsSent = resolveConflictsSentKey !== null
    && resolveConflictsSentKey === resolveConflictsKey(multiRepo, activeRepo?.name);
  useEffect(() => () => {
    if (resolveConflictsSentTimerRef.current) clearTimeout(resolveConflictsSentTimerRef.current);
  }, []);
  const switchImportedBranch = async () => {
    const sessionId = importedSession?.kind === "claude-code" ? importedSession.sessionId : undefined;
    // Check out the branch this banner names, not the transcript's latest.
    const branch = importedGitBranch;
    if (!sessionId || !branch || importedBranchBusy) return;
    const taskId = task.id;
    setImportedBranchBusy(true);
    setImportedBranchError(null);
    try {
      const res = await api.checkoutClaudeSession(sessionId, branch);
      if (currentTaskIdRef.current !== taskId) return;
      if ("error" in res) {
        setImportedBranchError(res.error);
        return;
      }
      // The checkout succeeded; a failed status refresh is left to the 5s
      // git-status poll rather than reported as a failed switch.
      try {
        const status = await api.getTaskGitStatus(taskId);
        if (currentTaskIdRef.current === taskId) setGitStatus(status);
      } catch {
        // The poll reconciles.
      }
    } catch (err) {
      if (currentTaskIdRef.current !== taskId) return;
      setImportedBranchError(err instanceof ApiError ? err.message : "Couldn't switch branch");
    } finally {
      if (currentTaskIdRef.current === taskId) setImportedBranchBusy(false);
    }
  };
  const retryImportedHistory = async () => {
    if (importRetryBusy) return;
    const taskId = task.id;
    setImportRetryBusy(true);
    setImportRetryError(null);
    try {
      if (importedSession?.kind === "opencode") await api.retryOpencodeSessionImport(taskId);
      else await api.retryClaudeSessionImport(taskId);
      if (currentTaskIdRef.current === taskId) setImportRetryOk(true);
    } catch (err) {
      if (currentTaskIdRef.current !== taskId) return;
      setImportRetryError(err instanceof ApiError ? err.message : "Couldn't retry the import");
    } finally {
      if (currentTaskIdRef.current === taskId) setImportRetryBusy(false);
    }
  };
  const sendResolveConflicts = async () => {
    // `resolveConflictsSent` in the guard turns the 5s "Sent to agent"
    // confirmation window into a lockout, not just a label — otherwise the
    // button re-enables the instant `resolvingConflicts` resets in `finally`
    // and a second click sends a duplicate merge prompt to the live
    // session (`sendRunInput` is deliberately retry:false).
    if (!canReach || modalPending || sending || backlogBusy || resolvingConflicts || resolveConflictsSent) return;
    // Belt-and-braces against the stale-`prStatus` case: even though the
    // reset effect and fetch-start clear above should keep `prStatus` in
    // sync with the current task's PR, refuse to send unless it still
    // matches the PR the button is currently showing.
    if (!parsedPrUrl || !prStatus || prStatus.pullNumber !== parsedPrUrl.number) return;
    // A multi-repository task runs at the workspace root, which is not a git
    // repository: the prompt has to name this PR repository's checkout
    // explicitly or every git command lands in the wrong place. The active
    // tab is the one whose `prUrl` produced `parsedPrUrl`/`prStatus`.
    const resolveRepo = multiRepo ? activeRepo : null;
    const prompt = buildResolveConflictsPrompt({
      repo: prStatus.repo,
      number: prStatus.pullNumber,
      title: null,
      headRef: prStatus.headRef,
      baseRef: prStatus.baseRef,
      repositoryPath: resolveRepo ? (resolveRepo.worktreePath ?? resolveRepo.path) : null,
      repositoryName: resolveRepo?.name ?? null,
    });
    // Captured before the first await — see `currentTaskIdRef`'s doc comment.
    const sentTaskId = task.id;
    // The repository tab this prompt is for, so its confirmation stays there.
    const sentKey = resolveConflictsKey(multiRepo, activeRepo?.name);
    setResolvingConflicts(true);
    setSendHint(null);
    try {
      const res = await deliver(prompt);
      if (res.delivered) {
        if (currentTaskIdRef.current === sentTaskId) {
          clearRebuilt();
          setRebuildNote(null);
        }
        void api.listRuns(sentTaskId).then((list) => {
          if (currentTaskIdRef.current !== sentTaskId) return;
          setRuns((prev) => reconcileById(prev, list, (r) => r.id));
        }).catch(() => {});
        if (currentTaskIdRef.current === sentTaskId) {
          nearBottomRef.current = true;
          requestAnimationFrame(() => {
            if (currentTaskIdRef.current !== sentTaskId) return;
            logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
          });
          if (resolveConflictsSentTimerRef.current) clearTimeout(resolveConflictsSentTimerRef.current);
          setResolveConflictsSentKey(sentKey);
          resolveConflictsSentTimerRef.current = setTimeout(() => setResolveConflictsSentKey(null), 5_000);
        }
      } else {
        if (currentTaskIdRef.current === sentTaskId) setSendHint(res.reason);
        // The button can be hidden by the time this resolves — archived,
        // a subagent tab (dock-level), or the mergeability re-fetch clearing
        // `prStatus` — any of which would make `sendHint` invisible, so
        // toast to surface the failure regardless.
        toast.error(res.reason);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (currentTaskIdRef.current === sentTaskId) setSendHint(msg);
      toast.error(msg);
    } finally {
      if (currentTaskIdRef.current === sentTaskId) setResolvingConflicts(false);
    }
  };

  // Drag/drop + paste capture for the message textarea, via the module
  // `NewTaskForm`/`CreateTaskFromIssueDialog`/`ResolveConflictsDialog` share
  // through `PromptComposer` — pathful files come straight through, blob
  // screenshots (macOS floating thumbnail, clipboard paste) get uploaded to
  // `~/.agetor/screenshots/` first. Captured items land both as chips in
  // `sendRefs` *and* as `[basename]` markers at the cursor. Built here
  // (rather than left to `PromptComposer`'s own internal instance) because
  // RunPanel owns an outer drop zone (the dock's `onDrop` below) that needs
  // to share this exact drop-hint/caret path — same reason `NewTaskForm`
  // builds its own instance for its aside-wide drop zone. `onReport` routes
  // capture status messages into `sendHint` instead of the hook's own
  // (otherwise-unused) internal `dropHint` state: `sendHint` is one shared
  // status line written by nine call sites (send, backlog CRUD, commit &
  // push, resolve conflicts) — a separate drop-only hint would let a stale
  // send error and a fresh drop hint show on screen at once.
  const capture = usePromptCapture({
    textareaRef: sendRef,
    setPrompt: setInput,
    setReferences: setSendRefs,
    onReport: setSendHint,
    mayLand: (items) => showsTask(task.id) || notAttached(items.map((i) => i.ref)),
  });
  /** Says that files whose upload or picker ended after a switch were not attached: the box shown then is another task's. */
  const notAttached = (refs: readonly TaskReference[]): false => {
    const names = refs.map((r) => escapeCapped(refBasename(r.path), 80)).join(", ");
    if (names) toast.warning(`${names} ${refs.length === 1 ? "was" : "were"} not attached: its task was closed or left in the meantime. Open the task and attach ${refs.length === 1 ? "the file" : "the files"} again.`);
    return false;
  };
  // Which tree the `@` file popover lists/validates against — derived via
  // the shared `fileScopeForTask` (src/shared/file-scope.ts), the single
  // source of truth for this rule across the webview, TUI and CLI. Declared
  // above the `capabilities` hoist below — it feeds `useAgentCapabilities`
  // the same scope, so project-level skill/command/MCP discovery reads
  // exactly this tree too, never a stale `task.branch`-against-the-source-repo
  // scope.
  // Multi-repository `@` scopes: the workspace root is not a git repo, so a
  // multi task lists each repository's worktree instead (issue #291). The
  // single-repository path is unchanged.
  const multiRepoScopes = useMemo(
    () => (multiRepo ? multiRepoFileScopes(task) : null),
    [multiRepo, task.worktreePath, task.repositories, task.isolation],
  );
  // What `@` lists: a chat offers the files of every folder of its project, though the orchestrator works in none of them.
  const atScopes = useMemo(() => (chat ? crewFileScopes(chat.crew.folders) : multiRepoScopes), [chat?.crew.folders, multiRepoScopes]);
  const fileScope = useMemo<FileScope>(() => {
    if (multiRepoScopes && multiRepoScopes.length > 0) {
      const active = multiRepoScopes.find((sc) => sc.name === activeRepo?.name) ?? multiRepoScopes[0]!;
      return active.ref ? { dir: active.dir, ref: active.ref } : { dir: active.dir };
    }
    const scope = fileScopeForTask(task);
    return scope.ref ? { dir: scope.dir, ref: scope.ref } : { dir: scope.dir };
  }, [task.worktreePath, task.isolation, task.workdir, task.baseRef, task.branchSource, task.branch, multiRepoScopes, activeRepo?.name]);
  // Hoisted above the composer's own internal calls (passed down via
  // `capabilities`/`savedPrompts` below) so the dock's Main ↔ subagent tab
  // switches and the archived-without-canSend swap — which unmount and
  // remount `<PromptComposer>` — don't refire the capabilities disk walk or
  // the saved-prompts fetch on every round trip. See the comment above
  // `sendRef`. Scoped by `fileScope` (the same `{dir, ref?}` pair the `@`
  // popover uses), not a separate workdir/branch pair — see that memo above.
  // A multi-repository discovery is one request per repository: hold it until
  // THIS task's event stream is ready (bound to `task.id`, like the composer's
  // `awaitReady` and `TerminalsSection`), so the per-repository burst doesn't
  // compete with the SSE subscription for the webview's connection budget on
  // a task switch. A single scope never waits (see the hook's doc).
  const capabilities = useAgentCapabilities(
    task.agent,
    multiScopesOrNull(multiRepoScopes) ?? fileScope,
    { awaitReady: () => awaitStreamReady(task.id), task: discoveryTask },
  );
  // The manager's slash commands are offered where `interceptManagerSlash`
  // takes them: in a Claude task's message box, not in New Task.
  const composerCapabilities = useMemo(
    () => (claudeTask ? { ...capabilities, commands: withManagerCommands(capabilities.commands) } : capabilities),
    // `capabilities` is a new object every render; its lists are not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [claudeTask, capabilities.commands, capabilities.extensions],
  );
  // What the Send button and the saved messages show they would do; Enter takes any connector's name (`enterManagerSlash`). The
  // lists may still be loading, be another folder's or be old, so a press asks again before anything is done (`routeManagerSlash`).
  const shownOwnCommands = useMemo(() => ownCommandNames(capabilities.commands), [capabilities.commands]);
  const managerSlash = managerSlashOf(extensions, messageText, sendRefs, shownOwnCommands, shownKnownServers);
  // A command of the task's own that runs instead of the manager, as the lists shown say: the Send button names it before Enter.
  const shownOwnRun = useMemo(
    () => (managerSlash === null ? ownCommandRunOf(extensions, messageText, sendRefs, capabilities.commands, shownKnownServers) : null),
    [managerSlash, extensions, messageText, sendRefs, capabilities.commands, shownKnownServers],
  );
  const savedPromptsState = useSavedPrompts();
  // Stable identity for RunEventList/UserMessageBlock's display-only path
  // shortening (see the `pathRoots` prop doc) — both are memoized, so a
  // fresh array each render would defeat them.
  const pathRoots = useMemo(
    () => [task.worktreePath, task.workdir],
    [task.worktreePath, task.workdir],
  );

  // Formatted handoff context (`docs/plans/formatted-handoff.md` K6), read by
  // the transcript's assistant bubbles, the step prompt bubble, its segments
  // and its attachment chips. Every input is reduced to something whose
  // identity only changes when its content does — the 2 s `runs` poll and
  // `reconcileById` hand back fresh arrays, and a fresh value here would
  // re-render every card in the transcript every poll.
  //
  // `settledRunIds` (A8): this task's runs that are no longer `running`,
  // keyed by a sorted id signature so an unchanged set keeps its identity.
  const settledRunKey = useMemo(
    () => runs.filter((r) => r.status !== "running").map((r) => r.id).sort().join("\n"),
    [runs],
  );
  const settledRunIds = useMemo<ReadonlySet<string>>(
    () => new Set(settledRunKey === "" ? [] : settledRunKey.split("\n")),
    [settledRunKey],
  );
  // The frozen graph: the parent run's snapshot once fetched, else what the
  // strip cache already holds for this parent (its first paint on a switch).
  // The ref read is re-evaluated whenever `pipelineStrip` changes — which is
  // exactly when the cache-hit paint or a fetch result lands.
  // Content-stabilised: the graph is frozen at run start, so a run that
  // changed only in its history keeps the same graph identity.
  const stepGraphRef = useRef<Signed<PipelineGraph | null> | null>(null);
  const stepGraph = useMemo<PipelineGraph | null>(() => {
    let graph: PipelineGraph | null = null;
    if (stepPipelineRun?.snapshot?.graph) graph = stepPipelineRun.snapshot.graph;
    else {
      const parentId = task.pipelineParentId;
      graph = parentId ? (pipelineStripCacheRef.current.get(parentId)?.graph ?? null) : null;
    }
    stepGraphRef.current = reuseIfSameContent(stepGraphRef.current, graph);
    return stepGraphRef.current.value;
  }, [stepPipelineRun, task.pipelineParentId, pipelineStrip]);
  // This step task's history record — the latest execution if a cycle ran
  // the same step task more than once.
  const stepRecordRef = useRef<Signed<PipelineStepRecord | null> | null>(null);
  const stepRecord = useMemo(() => {
    const history = stepPipelineRun?.history;
    let found: PipelineStepRecord | null = null;
    if (history) {
      for (let i = history.length - 1; i >= 0; i--) {
        if (history[i]!.taskId === task.id) {
          found = history[i]!;
          break;
        }
      }
    }
    stepRecordRef.current = reuseIfSameContent(stepRecordRef.current, found);
    return stepRecordRef.current.value;
  }, [stepPipelineRun, task.id]);
  const handoffStepId = task.pipelineStepId ?? stepRecord?.stepId ?? null;
  const handoffView = useMemo<HandoffViewValue>(
    () => ({
      enabled: handoffCardsOn,
      taskId: task.id,
      parentId: task.pipelineParentId ?? null,
      roots: pathRoots,
      homeDir: homeDir || null,
      stepId: handoffStepId,
      stepName: stepNameFor(stepGraph, handoffStepId),
      graph: stepGraph,
      run: stepPipelineRun,
      record: stepRecord,
      settledRunIds,
    }),
    [handoffCardsOn, task.id, task.pipelineParentId, pathRoots, homeDir, handoffStepId, stepGraph, stepPipelineRun, stepRecord, settledRunIds],
  );
  const onSendDragOver = (e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    // Always preventDefault on a file dragover so WKWebView doesn't fall back
    // to its native handler (navigate / open). The visual ring only lights up
    // when canSend is true, but the wrapper still claims the drop.
    e.preventDefault();
    if (canSend) setSendDragging(true);
  };
  const onSendDragLeave = (e: React.DragEvent) => {
    // Always clear when `canSend` flipped to false mid-drag — otherwise the
    // ring can outlive the drag if the task transitioned out of running.
    if (!canSend) { setSendDragging(false); return; }
    if (e.currentTarget === e.target) setSendDragging(false);
  };
  const onSendDrop = async (e: React.DragEvent) => {
    // preventDefault unconditionally so a stray drop while !canSend doesn't
    // hand the file to WKWebView's native handler.
    e.preventDefault();
    setSendDragging(false);
    if (!canSend) return;
    setSendHint(null);
    // This render's `capture` asks whether this render's task is still shown (`mayLand`).
    capture.handleResult(await captureDroppedOrPastedItems(e.dataTransfer, { kind: "drop" }));
  };

  // Captured as a local const (not read inline) so its narrowing to non-null
  // survives into the onClick closure below — TS drops narrowing on a mutable
  // property access once it's referenced inside a nested function expression.
  const prUrl = headerPrUrl;

  // Header status pill: one plain answer to "what is this task doing?".
  const panelStatus = taskPanelStatus({
    column: task.column,
    archived,
    pendingInteractions: canControl ? holdingCards : interactions.length,
    canControl,
    queued: task.crewQueuedAt != null,
    latestRun,
  });
  // A task that has never run can be started from the panel (it had no Run
  // button before; only the board card did). Pipeline parents and steps are
  // run by their pipeline, and an imported session continues by message.
  const canStartFromPanel = !!onRunTask
    && !archived
    && task.crewQueuedAt == null
    && !active
    && runsLoaded
    && runs.length === 0
    && !task.pipelineId
    && !task.pipelineParentId
    && !importedSession;
  // What an MCP server asks between turns has no card: the extensions' notice
  // shows it, on the Conversation tab like the cards.
  const extAsks = extOverview?.asks ?? [];
  const waitingAsk = interactionAsk(interactions, (t) => CLAUDE_PLAN_PROMPT_RE.test(t))
    || extensionAsk(extAsks.map((a) => a.server));
  // Scroll to the first open card (question, permission, plan), else to the
  // request of an MCP server, from the "Waiting for you" bar.
  const jumpToInteraction = () => {
    setPanelTab("conversation");
    if (interactions.length === 0) {
      requestAnimationFrame(() => {
        logRef.current?.closest('[role="tabpanel"]')?.querySelector<HTMLElement>('[data-testid="claude-ext-notice-ask"]')
          ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      });
      return;
    }
    if (activeStream !== "main") setActiveStream("main");
    requestAnimationFrame(() => {
      const el = logRef.current?.querySelector<HTMLElement>("[data-interaction-id]");
      el?.scrollIntoView({ block: "center", behavior: "smooth" });
    });
  };
  const jumpToLatest = () => {
    const el = logRef.current;
    if (!el) return;
    nearBottomRef.current = true;
    setShowJumpLatest(false);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  };
  // Same capture rationale as `prUrl` above, for the "View issue" header
  // affordance.
  const issueUrl = task.issueUrl;

  const toggleSearch = () => {
    if (searchOpen) {
      closeSearch();
      return;
    }
    setPanelTab("conversation");
    setSearchOpen(true);
    // The input isn't mounted yet on the render this triggers (the bar
    // renders conditionally on `searchOpen`): focus after the next paint.
    requestAnimationFrame(() => searchInputRef.current?.focus());
  };

  // Of the harness the lists show, which may still wait for the end of the turn.
  const looseText = chat ? CREW_LEAD_LOOSE[harnessKindOf(chat.crew.leadNext?.agent ?? task.agent, harnesses)] : undefined;

  return (
    <>
      {chat ? (
        <>
          {chat.barSlot && createPortal(
            <ProjectChatBar
              crew={chat.crew}
              lead={task}
              status={panelStatus}
              onStop={canControl && activeStream === "main" ? stop : null}
              searchOpen={searchOpen}
              onSearch={toggleSearch}
              harnesses={harnesses}
              stacks={stacks}
              agents={agents}
              agentModels={agentModels}
              harnessModels={harnessModels}
              onTaskFieldsChanged={onTaskFieldsChanged}
            />,
            chat.barSlot,
          )}
          <div className="shrink-0 space-y-1 border-b border-border/60 px-5 py-1.5 text-xs empty:hidden" data-testid="lead-stack">
            <HarnessStackBanner inChat task={task} stacks={stacks} harnesses={harnesses} onRunTask={onRunTask} onOpenSettingsHarnesses={onOpenSettingsHarnesses} />
            <SwitchAccountControl part="scheduled" task={task} stacks={stacks} harnesses={harnesses} onTaskFieldsChanged={onTaskFieldsChanged} />
          </div>
          {looseText && <p className="shrink-0 border-b border-border/60 px-5 py-1.5 text-xs text-warning" data-testid="lead-loose">{looseText}</p>}
        </>
      ) : (
      <header className="border-b border-border/60 px-4 pb-2.5 pt-3" data-testid="task-panel-header">
        <div className="flex items-start gap-2">
          <TaskStatusPill status={panelStatus} todo={panelStatus.kind === "running" ? todoProgress : null} />
          <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
          {!archived && task.crewQueuedAt != null && (
            <Button
              size="sm"
              variant="outline"
              className="h-8"
              data-testid="task-panel-stop-waiting"
              onClick={() => void api.unqueueTask(task.id).catch((e: unknown) => toast.error(e instanceof Error ? e.message : "Could not take the task out of the line."))}
            >
              Stop waiting
            </Button>
          )}
          {canStartFromPanel && (
            <Button
              size="sm"
              className="h-8 gap-1.5"
              data-testid="task-panel-run"
              disabled={startingFor === task.id}
              onClick={() => {
                if (!onRunTask) return;
                const id = task.id;
                setStartingFor(id);
                void Promise.resolve(onRunTask(task)).finally(() => setStartingFor((cur) => (cur === id ? null : cur)));
              }}
            >
              <Play className="size-3.5" /> {startingFor === task.id ? "Starting…" : "Run"}
            </Button>
          )}
          {/* Lives in the header (not the composer chip row) so the link stays
              reachable on archived tasks and after orphan reconciliation
              clears the resumable run — pr_url is durable, the link must be
              too. When the URL parses to a PR number, open the in-app detail
              subpage directly; otherwise (an unrecognized provider URL
              shape) fall back to the plain external link, as before. */}
          {prUrl && scopePrs.length > 1 && (
            <Tooltip align="end" label={`Open one of the ${scopePrs.length} pull requests created for this task`}>
              <Button
                size="icon"
                variant="outline"
                aria-label="View PR"
                aria-haspopup="menu"
                data-testid="view-pr-menu-button"
                onClick={(e) => {
                  const r = e.currentTarget.getBoundingClientRect();
                  setPrMenu({ x: r.left, y: r.bottom + 4 });
                }}
              >
                <GitPullRequest className="size-4" />
              </Button>
            </Tooltip>
          )}
          {prUrl && scopePrs.length <= 1 && (
            <Tooltip align="end" label="Open the pull request created for this task">
              {parsePullNumber(prUrl) != null ? (
                <Button
                  size="icon"
                  variant="outline"
                  onClick={() => onViewPullRequest({
                    projectPath: multiRepo
                      ? (activeRepo?.worktreePath ?? activeRepo?.path ?? task.workdir)
                      : task.workdir,
                    prUrl,
                  })}
                  aria-label="View PR"
                >
                  <GitPullRequest className="size-4" />
                </Button>
              ) : (
                <ExternalLink
                  href={prUrl}
                  className={cn(buttonVariants({ variant: "outline", size: "icon" }), "text-foreground no-underline hover:no-underline")}
                  aria-label="View PR"
                >
                  <GitPullRequest className="size-4" />
                </ExternalLink>
              )}
            </Tooltip>
          )}
          {/* Durable "View issue" sibling of "View PR" above — same
              rationale (header, not the composer chip row) and the same
              in-app-detail-vs-external-link branch, keyed on whether
              `issueUrl` parses to a recognized provider issue URL. */}
          {issueUrl && (
            <Tooltip align="end" label="Open the issue this task was created from">
              {parseIssueUrl(issueUrl) != null ? (
                <Button
                  size="icon"
                  variant="outline"
                  onClick={() => onViewIssue({ projectPath: issueProjectPath(task, activeRepo), issueUrl })}
                  aria-label="View issue"
                  data-testid="view-issue"
                >
                  <CircleDot className="size-4" />
                </Button>
              ) : (
                <ExternalLink
                  href={issueUrl}
                  className={cn(buttonVariants({ variant: "outline", size: "icon" }), "text-foreground no-underline hover:no-underline")}
                  aria-label="View issue"
                  data-testid="view-issue"
                >
                  <CircleDot className="size-4" />
                </ExternalLink>
              )}
            </Tooltip>
          )}
          {/* Manual re-check — only once a first fetch has settled, so it
              doesn't appear (and immediately duplicate) the initial load. */}
          {parsedPrUrl && (prStatus != null || prStatusError != null) && (
            <Tooltip align="end" label={prStatusError ?? "Re-check PR mergeability"}>
              <Button
                size="icon"
                variant="ghost"
                onClick={refreshPrStatus}
                disabled={prStatusLoading}
                aria-label={prStatusError ? `Re-check PR status — ${prStatusError}` : "Re-check PR status"}
              >
                <RefreshCw className="size-4" />
              </Button>
            </Tooltip>
          )}
          <Tooltip align="end" label="View this task's changes (git diff)">
            <Button
              size="icon"
              variant="outline"
              onClick={() => onShowDiff(task)}
              aria-label="View diff"
            >
              <GitCompare className="size-4" />
            </Button>
          </Tooltip>
          <Tooltip
            align="end"
            label={
              openFolderUnavailable
                ?? (task.worktreePath
                  ? `Open the worktree in your file manager: ${task.worktreePath}`
                  : `Open the working folder in your file manager: ${task.workdir}`)
            }
          >
            <Button
              size="icon"
              variant="outline"
              // Not `disabled`: a disabled button gets no hover, and the
              // tooltip is what explains why a never-started multi task has
              // no folder yet. The click says so too.
              aria-disabled={openFolderUnavailable ? true : undefined}
              className={openFolderUnavailable ? "opacity-50" : undefined}
              onClick={() => {
                if (openFolderUnavailable) {
                  toast.info(openFolderUnavailable);
                  return;
                }
                void api.openPath({
                  path: task.worktreePath ?? task.workdir,
                  taskId: task.id,
                }).catch((err: unknown) => {
                  // Single tasks stay best-effort and silent; a multi task's
                  // workspace failing to open is worth saying out loud.
                  if (multiRepo) toast.error(err instanceof Error ? err.message : "Could not open the workspace folder");
                });
              }}
              aria-label="Open working folder"
            >
              <FolderOpen className="size-4" />
            </Button>
          </Tooltip>
          {/* The manager of Claude's MCP servers, plugins and skills. The
              count is what waits for the user, or, muted, the servers that are
              just not connected; the tooltip says it in words. */}
          {claudeTask && (
            <Tooltip align="end" label={extSigns.title}>
              <Button
                ref={managerButtonRef}
                size="icon"
                variant="outline"
                className="relative"
                onClick={() => openManager()}
                aria-label="Manage extensions"
                data-testid="claude-ext-button"
              >
                <Blocks className="size-4" />
                {extBadge && (
                  <span
                    aria-hidden
                    data-testid="claude-ext-badge"
                    data-tone={extBadge.tone}
                    className={cn(
                      "absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-3xs font-semibold leading-none",
                      extBadge.tone === "warning" ? "bg-warning text-warning-foreground" : "border border-border bg-muted text-muted-foreground",
                    )}
                  >
                    {extBadge.count > 99 ? "99+" : extBadge.count}
                  </span>
                )}
              </Button>
            </Tooltip>
          )}
          {/* Stop targets the main run. Hide it while viewing a read-only
              background-agent tab so the control doesn't read as "stop this
              agent" — switch back to Main to stop the task. */}
          {!archived && canControl && activeStream === "main" && (
            <Tooltip align="end" label="Stop the agent's current turn">
              <Button size="sm" variant="destructive" className="h-8 gap-1.5" onClick={stop} aria-label="Stop" data-testid="task-panel-stop">
                <Square className="size-3.5" /> Stop
              </Button>
            </Tooltip>
          )}
          {/* Step tasks can't be archived individually — the server 409s
              it, since the parent pipeline task owns their lifecycle (D9,
              docs/plans/pipelines.md). Gated out here rather than left to
              fail on click. */}
          {!task.pipelineParentId && !archived && (task.column === "done" || active) && (
            <Tooltip align="end" label={active ? "Stop the running agent and archive task" : "Archive task"}>
              <Button
                size="icon"
                variant="outline"
                onClick={() => onArchive(task)}
                aria-label={active ? "Stop the running agent and archive task" : "Archive task"}
              >
                <Archive className="size-4" />
              </Button>
            </Tooltip>
          )}
          {!task.pipelineParentId && archived && (
            <Tooltip align="end" label="Unarchive task">
              <Button size="icon" variant="outline" onClick={() => onUnarchive(task)} aria-label="Unarchive">
                <ArchiveRestore className="size-4" />
              </Button>
            </Tooltip>
          )}
          <BrowserButton owner={browserOwnerOf(task)} />
          <Tooltip align="end" label="Search messages">
            <Button
              size="icon"
              variant="ghost"
              aria-label="Search messages"
              aria-expanded={searchOpen}
              onClick={toggleSearch}
            >
              <Search className="size-4" />
            </Button>
          </Tooltip>
          <Tooltip align="end" label="Close task details">
            <Button size="icon" variant="ghost" onClick={onClose} aria-label="Close task details">
              <X className="size-4" />
            </Button>
          </Tooltip>
          </div>
        </div>
        <h2 className="mt-2 line-clamp-2 break-words text-base font-semibold leading-snug" title={task.title} data-testid="task-panel-title">{task.title}</h2>
        {multiRepo && (
          // Per-repository selector (issue #291): the diff tabs' sibling for
          // status, PR head/path and new terminal cwd.
          <div className="mt-1 flex flex-wrap gap-1" role="tablist" aria-label="Repositories">
            {(task.repositories ?? []).map((r) => {
              // A repository whose checkout or source can't be read (deleted,
              // no longer a git repository) is marked so the user can find
              // the one to remove from the task details.
              const problem = repositoryProblem(r, gitStatusForRepo(r.name));
              return (
                <button
                  key={r.name}
                  type="button"
                  role="tab"
                  aria-selected={(activeRepo?.name ?? null) === r.name}
                  data-testid={`run-repo-tab-${r.name}`}
                  data-repo-problem={problem ? "" : undefined}
                  title={problem ?? undefined}
                  onClick={() => setRepoTab(r.name)}
                  className={cn(
                    "inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 font-mono text-[10px]",
                    (activeRepo?.name ?? null) === r.name
                      ? (problem ? "bg-warning/15 text-warning" : "bg-info/15 text-info")
                      : (problem ? "text-warning hover:bg-muted" : "text-muted-foreground hover:bg-muted"),
                  )}
                >
                  {problem && <AlertTriangle className="size-2.5" aria-hidden />}
                  {r.name}
                </button>
              );
            })}
          </div>
        )}
        {held && (
          <div className="mt-1 text-xs text-warning" data-testid="task-panel-held">
            It waits for you to press Run: {HELD_TEXT[held]}.
          </div>
        )}
        {task.crewStartError && (
          <div className="mt-1 text-xs text-warning" data-testid="task-panel-start-error">
            It could not start when its turn came: {task.crewStartError}
          </div>
        )}
        <HarnessStackBanner
          task={task}
          stacks={stacks}
          harnesses={harnesses}
          onRunTask={onRunTask}
          onOpenSettingsHarnesses={onOpenSettingsHarnesses}
        />
        {importedSession && (
          <div
            className="mt-1 space-y-1 text-xs"
            data-testid={importedSession.kind === "opencode" ? "imported-opencode-status" : "imported-claude-status"}
          >
            {importedSession.kind === "claude-code" && importedBranchMismatch && (
              <p className="text-warning" data-testid="imported-claude-branch">
                This session was on <span className="font-mono">{importedGitBranch}</span>, folder is on{" "}
                <span className="font-mono">{folderBranch}</span>.
                <button
                  type="button"
                  className="ml-2 underline disabled:opacity-50"
                  data-testid="imported-claude-switch"
                  disabled={importedBranchBusy}
                  onClick={() => { void switchImportedBranch(); }}
                >
                  Switch to {importedGitBranch}
                </button>
              </p>
            )}
            {importedBranchError && (
              <p className="text-destructive" data-testid="imported-claude-switch-error">{importedBranchError}</p>
            )}
            {importedSession.status === "importing" && (
              <p className="text-muted-foreground">
                {importedSession.kind === "opencode" ? "OpenCode history is still importing…" : "Importing history…"}
              </p>
            )}
            {importedSession.status === "failed" && !importRetryOk && (
              <p className="text-destructive">
                {importRetryBusy
                  ? "Retrying…"
                  : (importRetryError ?? importedSession.error ?? "Import failed")}
                <button
                  type="button"
                  className="ml-2 underline disabled:opacity-50"
                  data-testid={importedSession.kind === "opencode" ? "imported-opencode-retry" : "imported-claude-retry"}
                  disabled={importRetryBusy}
                  onClick={() => { void retryImportedHistory(); }}
                >
                  Retry
                </button>
              </p>
            )}
            {importRetryError && importedSession.status !== "failed" && (
              <p
                className="text-destructive"
                data-testid={importedSession.kind === "opencode" ? "imported-opencode-retry-error" : "imported-claude-retry-error"}
              >
                {importRetryError}
              </p>
            )}
          </div>
        )}
        <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
          <span className="truncate">
            {harnesses.find((h) => h.id === task.agent)?.label ?? task.agent}
            {(() => {
              // No chip for a one-account stack: it cannot fail over.
              const at = stackPositionFor(stacks, task.agent);
              if (!at) return null;
              return <span className="text-info"> · {at.text}</span>;
            })()}
            {(task.model ?? DEFAULT_MODEL[kind]) && <> · {modelDisplayName(kind, task.model ?? DEFAULT_MODEL[kind] ?? "")}</>}
            {activeTaskBranch && !branchDrift.drifted && <> · <span className="font-mono">{activeTaskBranch}</span></>}
            {branchDrift.drifted && (
              <>
                {" · "}
                <span className="font-mono" title={driftTitle(activeTaskBranch)}>{branchDrift.live}</span>{" "}
                <span
                  data-testid="run-panel-branch-drift"
                  title={driftTitle(activeTaskBranch)}
                  className={cn(
                    "rounded px-1 py-px text-[10px] font-medium",
                    activeBranchSource === "existing" ? "bg-warning/15 text-warning" : "bg-info/15 text-info",
                  )}
                >
                  {activeBranchSource === "existing" ? "not on PR head" : "drifted"}
                </span>
              </>
            )}
            {(multiRepo ? activeRepo?.baseRef : task.baseRef) && (
              <> · <span className="font-mono opacity-70">base {(multiRepo ? activeRepo?.baseRef : task.baseRef)!.slice(0, 7)}</span></>
            )}
          </span>
          <SwitchAccountControl
            task={task}
            stacks={stacks}
            harnesses={harnesses}
            onTaskFieldsChanged={onTaskFieldsChanged}
          />
          {/* The latest run's origin (imported, started by the agent, automatic)
              and its usage, provider and session title (the harnesses that
              report them), at a glance; every run's are on the Runs tab, so
              the origin badge steps aside while that tab shows (one test id). */}
          {latestRun && (latestRun.origin === "imported" || latestRun.origin === "agent" || latestRun.origin === "continuation" || usageByRunId.get(latestRun.id) || providerByRunId.get(latestRun.id) || titleByRunId.get(latestRun.id)) && (
            <span className="flex min-w-0 items-center gap-1.5 font-mono text-[10px]" data-testid="task-panel-run-chips">
              {panelTab !== "runs" && <RunOriginBadges run={latestRun} />}
              {usageByRunId.get(latestRun.id) && <UsageChip usage={usageByRunId.get(latestRun.id)!} />}
              {providerByRunId.get(latestRun.id) && <ProviderChip provider={providerByRunId.get(latestRun.id)!} />}
              {titleByRunId.get(latestRun.id) && <SessionTitleChip title={titleByRunId.get(latestRun.id)!} />}
            </span>
          )}
          {agentProfileDisplay && agentProfileForCard && (
            <span data-testid="task-agent-profile-chip" title={agentProfileDisplay.summary} className="shrink-0">
              <AgentProfileCard
                profile={agentProfileForCard}
                harnesses={harnesses}
                variant="chip"
                deleted={agentProfileDisplay.deleted}
              />
            </span>
          )}
        </div>
      </header>
      )}

      {/* Pipeline strip (T9, D7 in docs/plans/pipelines.md) — a step task's
          panel gets a slim banner naming the pipeline + step it belongs to,
          with a shortcut into the full-page run view; a pipeline-PARENT
          task (normally never opened here — App routes those straight to
          the run view — but reachable e.g. via the Worktrees dialog) gets
          the same banner pointed at itself instead. The two are mutually
          exclusive: a task is either a step or helper (`pipelineParentId`
          set) or a parent (`pipelineId` set), never both. */}
      {task.pipelineParentId ? (
        <div
          data-testid="run-panel-pipeline-strip"
          data-strip-kind={task.helperOfTaskId != null ? "helper" : "step"}
          className="flex items-center justify-between gap-2 border-b border-border/60 bg-info/10 px-3 py-1.5 text-xs text-info"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <Workflow className="size-3.5 shrink-0" aria-hidden />
            <span className="truncate" data-testid="run-panel-pipeline-strip-text">
              <PipelineStripText state={pipelineStrip} helper={task.helperOfTaskId != null} />
            </span>
          </span>
          <Button
            size="sm"
            variant="outline"
            className="h-6 shrink-0 px-2 text-[10px]"
            data-testid="run-panel-open-pipeline"
            // The parent 404'd (L-A10) — there's no run view to open, and
            // App's own vanished-row sync would bounce it straight back.
            disabled={pipelineStrip === "missing"}
            title={pipelineStrip === "missing" ? "The pipeline task was deleted" : undefined}
            onClick={() => {
              // Close first — otherwise the run view opens behind this
              // non-portaled `fixed` <aside> (z-40 > the page views' < 30)
              // and reads as if the click did nothing (m22b).
              onClose();
              onOpenPipeline(task.pipelineParentId!);
            }}
          >
            Open pipeline
          </Button>
        </div>
      ) : task.pipelineId ? (
        <div
          data-testid="run-panel-pipeline-strip"
          className="flex items-center justify-between gap-2 border-b border-border/60 bg-info/10 px-3 py-1.5 text-xs text-info"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <Workflow className="size-3.5 shrink-0" aria-hidden />
            <span className="truncate">Pipeline task — open the pipeline view</span>
          </span>
          <Button
            size="sm"
            variant="outline"
            className="h-6 shrink-0 px-2 text-[10px]"
            data-testid="run-panel-open-pipeline"
            onClick={() => {
              // Same close-before-open rationale as the step-task button above.
              onClose();
              onOpenPipeline(task.id);
            }}
          >
            Open pipeline
          </Button>
        </div>
      ) : null}

      {/* "Waiting for you": a card (question, permission, plan) is open and
          the turn is parked on the person, or an MCP server asks for
          something between turns. Shown on every tab, so a person reading the
          diff or a terminal still sees it. */}
      {waitingAsk !== "" && !archived && (
        <div
          data-testid="task-panel-waiting"
          className="flex items-center gap-2 border-b border-warning/30 bg-warning/10 px-4 py-2 text-xs text-warning"
        >
          <HelpCircle className="size-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1 truncate font-medium">{waitingAsk}</span>
          <Button size="sm" variant="outline" className="h-6 shrink-0 px-2 text-[11px]" onClick={jumpToInteraction} data-testid="task-panel-waiting-jump">
            Jump to it
          </Button>
        </div>
      )}

      {!chat && <TaskPanelTabs
        tab={panelTab}
        tabs={taskPanelTabs(tests !== null)}
        onSelect={setPanelTab}
        testsFailed={tests !== null && tests.tests.results.some((r) => isFailed(r.status))}
        counts={{
          terminal: task.openTerminalCount,
          runs: runs.length,
        }}
        changesDot={!!activeGitStatus && !activeGitStatus.ignored && (activeGitStatus.hasChanges || activeGitStatus.ahead > 0)}
        waiting={interactions.length > 0 || extSigns.waiting > 0}
        // On the Conversation tab the extensions' notice is in view and says it itself.
        waitingSaid={interactions.length === 0 && panelTab === "conversation"}
      />}

      {/* In a project's chat the messages count for no height, so that the terminal below leaves room for the rest
          (docs/architecture/crews.md#the-terminal). */}
      <div className={cn("relative flex min-h-0 flex-1 flex-col", chat && "[contain:size]")}>
      {/* The Conversation tab. Kept mounted (display: none) while another tab
          shows, so the stream, the scroll pin and the search keep their state. */}
      <div
        {...(chat ? {} : { role: "tabpanel", id: "task-panel-tabpanel-conversation", "aria-labelledby": "task-panel-tab-conversation" })}
        data-testid="conversation-pane"
        className={cn("min-h-0 flex-1 flex-col", panelTab === "conversation" ? "flex" : "hidden")}
      >
      {searchOpen && (
        <div data-search-open={inChat && !open ? undefined : ""} className="flex items-center gap-2 border-b border-border/60 px-3 py-2">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <Input
              ref={searchInputRef}
              {...IDENTIFIER_INPUT_PROPS}
              aria-label="Search messages"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  if (isImeKey(e)) return;
                  e.preventDefault();
                  stepSearch(e.shiftKey ? -1 : 1);
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  closeSearch();
                }
              }}
              placeholder="Search messages…"
              className="h-8 pl-8 text-xs"
              dictate="search"
            />
          </div>
          <span aria-live="polite" className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
            {matches.length === 0 ? "0/0" : `${activeMatchPosition + 1}/${matches.length}`}
          </span>
          <Tooltip align="end" label="Previous match">
            <Button
              size="icon"
              variant="ghost"
              className="size-7"
              disabled={matches.length === 0}
              onClick={() => stepSearch(-1)}
              aria-label="Previous match"
            >
              <ChevronUp className="size-3.5" />
            </Button>
          </Tooltip>
          <Tooltip align="end" label="Next match">
            <Button
              size="icon"
              variant="ghost"
              className="size-7"
              disabled={matches.length === 0}
              onClick={() => stepSearch(1)}
              aria-label="Next match"
            >
              <ChevronDown className="size-3.5" />
            </Button>
          </Tooltip>
          <Tooltip align="end" label="Close search">
            <Button size="icon" variant="ghost" className="size-7" onClick={closeSearch} aria-label="Close search">
              <X className="size-3.5" />
            </Button>
          </Tooltip>
        </div>
      )}

      {showSubagentTabs && (
        <SubagentTabs
          taskId={task.id}
          subagents={subagentList}
          active={activeStream}
          onSelect={(id) => {
            nearBottomRef.current = true; // pin the new stream to its latest message
            setActiveStream(id);
          }}
        />
      )}

      {/* Notes about the run itself (legacy start, reconnecting, sign in) and the
          background commands the host still runs, each with its own Stop. Both
          render nothing when there is nothing to say. */}
      <RunNotes runs={runs} events={events} />
      {/* What this task's MCP servers need from the user. Keyed per task: a half-filled form of a server's request belongs to
          the task it was opened for. */}
      {claudeTask && (
        // Always there for a Claude task, and without a size of its own: the focus of a button that took its own block away
        // (an answer, Apply now, Restart) goes here instead of to the top of the page. In a short window it gives up height
        // before the message box does, but with something to say it never becomes an empty strip.
        <div ref={focusHomeRef} tabIndex={-1} role="group" aria-label="What the extensions need" className="flex min-h-0 shrink-[1000] flex-col focus-visible:outline-none [&:not(:empty)]:min-h-14">
          <ClaudeExtNotice key={`claude-ext-notice-${task.id}`} taskId={task.id} overview={extOverview} turnOpen={active} onOpenManager={openManager} />
        </div>
      )}
      {/* A session an earlier build left still holds the task and no run of it is live: the header has no Stop then,
          and messages wait for the session (review M22). A followed run keeps its note in RunNotes and its own Stop. */}
      {(() => {
        const held = runs.find((r) => r.taskId === task.id && r.status !== "running" && r.legacyNote);
        if (!held) return null;
        return (
          <div className="shrink-0 border-b border-border/60 px-3 py-2">
            <Notice
              tone="warning"
              data-testid="run-legacy-held"
              action={
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  data-testid="run-legacy-stop"
                  onClick={() => void api.cancelRun(held.id).catch((e: unknown) => toast.error(e instanceof Error ? e.message : "Could not stop the earlier session."))}
                >
                  Stop earlier session
                </Button>
              }
            >
              {held.legacyNote}
            </Notice>
          </div>
        );
      })()}
      <BackgroundCommands key={`background-commands-${task.id}`} taskId={task.id} enabled={shouldPollBackgroundCommands(task, kind)} />

      {/* Full-bleed section with inner padding, matching RunsList /
          TerminalsSection above — the card itself is rounded, so it needs the
          px-3 inset to avoid sitting flush against the panel edges. */}
      {todoProgress && (
        <div className="border-b border-border/60 px-3 py-2">
          <TodoProgressCard progress={todoProgress} />
        </div>
      )}

      {/* The transcript takes what is left, and starts from 6rem: in a short window the extensions' notice above it shrinks too,
          not only this. Both shrink long before the blocks with a size of their own (a todo card) give up any of theirs. */}
      <div className="relative flex min-h-0 flex-[1_1000_6rem] flex-col">
      <div
        ref={logRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          const fromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
          const at = {
            fromBottom,
            scrollTop: el.scrollTop,
            lastScrollTop: followTopRef.current,
            nearBottomPx: NEAR_BOTTOM_PX,
          };
          const following = followsBottom({
            ...at,
            following: nearBottomRef.current,
            userResize: performance.now() < pinSuppressUntilRef.current,
          });
          nearBottomRef.current = following;
          followTopRef.current = nextFollowTop({ ...at, following });
          // Only a change re-renders: scroll events fire per frame.
          const farUp = fromBottom > JUMP_LATEST_PX;
          setShowJumpLatest((cur) => (cur === farUp ? cur : farUp));
        }}
        // Capture-phase so it fires before any in-log click handler (a
        // collapsible's "Show more" toggle, a card's own setOpen, etc.).
        // Arms `pinSuppressUntilRef` for a short window so the ResizeObserver
        // pin effect doesn't hijack the resize that toggle causes — see the
        // comment above that effect for the full rationale.
        onPointerDownCapture={() => {
          pinSuppressUntilRef.current = performance.now() + 400;
        }}
        // `min-w-0` lets the inner content actually shrink when long
        // unbreakable strings (paths, URLs) try to exceed the panel
        // width; `overflow-x-hidden` keeps the panel from gaining a
        // horizontal scrollbar — text wraps via `break-all` on the
        // problematic spots instead.
        // `[overflow-anchor:none]` disables the browser's native scroll
        // anchoring on this container. This component already owns
        // bottom-pinning end to end (the two pin paths below), so native
        // anchoring is just a second, uncoordinated writer of `scrollTop`.
        // It mattered most on the live→rebuilt `displayedEvents` swap: every
        // event gets a new React key, so the whole transcript remounts, and
        // anchoring — seeing a wholesale DOM replacement — picked an
        // arbitrary new anchor node and jumped `scrollTop` to keep it in
        // view. Before this fix (when path 1 was still a plain `useEffect`
        // and this property wasn't set), that scroll event landed before
        // either pin effect got a chance to run, latching `nearBottomRef`
        // false and permanently de-arming both auto-scroll paths for the
        // rest of the panel's life — this property, together with
        // converting path 1 to a layout effect (see the pin-paths comment
        // above), is what closes that hole.
        data-testid="transcript-log"
        className={cn("min-w-0 flex-1 overflow-y-auto overflow-x-hidden p-3 leading-relaxed [overflow-anchor:none]", chat ? "px-5 text-sm" : "text-xs")}
      >
        <div ref={logContentRef} className={chat ? "mx-auto w-full max-w-3xl" : undefined}>
          {/* "Load earlier messages" — only meaningful once we have a real DB
              cursor to page from (see StreamEvent's `dbId` doc comment for why
              `earliestId` can go null). Sits above everything else in the
              scrollback, including the rebuild-from-JSONL row below. Lives
              inside the `logContentRef` wrapper so its appearance/removal is
              a content-size change the ResizeObserver pin effect can see —
              though a pin never actually fires from it: the button is only
              reachable at the top of the scrollback (nearBottomRef false),
              and clicking it arms the pointerdown suppression window anyway. */}
          {hasMoreEarlier && earliestId != null && (
            <div className="mb-2 flex justify-center">
              <Button
                size="sm"
                variant="outline"
                onClick={loadEarlierEvents}
                disabled={loadingEarlier}
                className="h-6 px-2 text-[10px] uppercase tracking-wide text-muted-foreground"
              >
                {loadingEarlier ? "Loading…" : "Load earlier messages"}
              </Button>
            </div>
          )}
          {/* Set by a snapshot reset: the reconnect could not replay the gap
              and swapped in the latest window. Persists until the next task
              switch (reset effect above). */}
          {streamGapNotice && (
            <div
              className="mb-2 text-center text-[11px] text-muted-foreground"
              data-testid="transcript-gap-notice"
            >
              {TASK_STREAM_GAP_NOTICE}
            </div>
          )}
          {!runsLoaded && displayedEvents.length === 0 ? (
            // Gated on BOTH `runsLoaded` and `displayedEvents.length` — the SSE
            // subscription is now issued before `listRuns` (see the stream-first
            // task-switch work), so a replay can land its events before the
            // slower `listRuns` response arrives. Showing the skeleton on
            // `!runsLoaded` alone would hide those already-rendered events
            // behind "Loading messages…" until `listRuns` finally resolves.
            <div className="text-muted-foreground" data-testid="transcript-loading">Loading messages…</div>
          ) : runsLoaded && runs.length === 0 && chat ? (
            chat.empty
          ) : runsLoaded && runs.length === 0 ? (
            <div className="text-muted-foreground">
              {task.crewQueuedAt != null
                ? "This task waits for a free place in its project. It starts by itself."
                : "This task hasn't run yet. Press Run to start the agent."}
            </div>
          ) : (
            <TranscriptContent
              subagent={activeStream === "main" ? undefined : subagentList.find((x) => x.id === activeStream)}
              // An open card stays while a reconnect swaps the messages for a fresh window.
              empty={streamEvents.length === 0 && interactions.length === 0}
            >
              <div className={cn("mb-2 flex items-center justify-between gap-2", chat && "hidden")}>
                {activeStream === "main" && latestRun?.claudeSessionId ? (
                  <button
                    type="button"
                    onClick={() => void rebuildFromJsonl()}
                    disabled={rebuildBusy}
                    className="rounded-md border border-border/60 bg-card px-2 py-0.5 text-[10px] uppercase tracking-wide text-muted-foreground hover:bg-accent/40 disabled:opacity-50"
                    title="Re-parse the latest run's events from claude's on-disk session JSONL. Useful when the stored events were truncated by an older agetor version."
                  >
                    {rebuildBusy
                      ? "Reloading…"
                      : rebuilt
                        ? `Reload from JSONL (${rebuilt.events.length} events)`
                        : "Load from session JSONL"}
                  </button>
                ) : <span />}
                {rebuildNote && (
                  <span className="text-[10px] text-muted-foreground">{rebuildNote}</span>
                )}
              </div>
              <HandoffViewContext.Provider value={handoffView}>
                <RunEventList
                  events={displayedEvents}
                  stickyUserMessages={stickyUserMessages}
                  interactions={interactions}
                  onInteractionResolved={dismissInteraction}
                  onChatAbout={canChatAbout ? chatAbout : undefined}
                  runStatus={activeRunStatus}
                  indicatorMode={indicatorMode}
                  holdSummary={holdSummary}
                  recoveryNotice={liveRecoveryNotice}
                  pausedRecovery={pausedRecovery}
                  taskId={task.id}
                  pathRoots={pathRoots}
                  plans={kind === "cursor" || kind === "copilot" || kind === "claude-code" ? plans : NO_PLANS}
                  onOpenPlan={onOpenPlan}
                  agentKind={kind}
                  claudeExt={claudeTask}
                  ownCommands={shownOwnCommands}
                  knownServers={shownKnownServers}
                />
              </HandoffViewContext.Provider>
            </TranscriptContent>
          )}
        </div>
      </div>
      {showJumpLatest && (
        <Button
          size="sm"
          variant="secondary"
          data-testid="transcript-jump-latest"
          onClick={jumpToLatest}
          className="absolute bottom-3 left-1/2 h-7 -translate-x-1/2 gap-1 rounded-full border border-border/60 px-3 text-[11px] shadow-md"
        >
          <ArrowDown className="size-3.5" /> Jump to latest
        </Button>
      )}
      </div>
      </div>

      {panelTab === "changes" && (
        <TaskChangesPane
          key={`changes-${task.id}`}
          task={task}
          repo={multiRepo ? (activeRepo?.name ?? null) : null}
          gitStatus={activeGitStatus ?? null}
          onShowDiff={onShowDiff}
        />
      )}

      {panelTab === "tests" && tests && <TaskTestsPane key={`tests-${task.id}`} owner={testsOwner} tests={tests} />}

      {panelTab === "runs" && (
        <RunsPane runs={runs} runsLoaded={runsLoaded} usageByRun={usageByRunId} providerByRun={providerByRunId} titleByRun={titleByRunId} />
      )}
      {/* The Details tab. Editable inline when the task is idle — agent /
          mode / model / effort each PATCH the task on change, and if a live
          claude session exists the backend applies the change to it so the
          conversation context survives the edit. */}
      {panelTab === "details" && (
      <TaskDetails
        task={task}
        agents={agents}
        harnesses={harnesses}
        stacks={stacks}
        limitStates={limitStates}
        agentProfileDisplay={agentProfileDisplay}
        agentProfileForCard={agentProfileForCard}
        onOpenSettingsAgents={onOpenSettingsAgents}
        agentModels={agentModels}
        harnessModels={harnessModels}
        onRefreshModels={onRefreshModels}
        homeDir={homeDir}
        onTaskFieldsChanged={onTaskFieldsChanged}
        liveBranch={activeGitStatus?.branch ?? null}
        repoStatusFor={gitStatusForRepo}
        onViewPullRequest={onViewPullRequest}
        // "Has this task ever run" for the Agent-details dialog's status
        // line — the union of every signal in scope, since each is
        // individually incomplete: `runs` (this component's own polled
        // `GET /tasks/:id/runs` history) is the most truthful match for the
        // orchestrator's own freeze gate (`runs.countForTask(task.id) === 0`,
        // docs/architecture/agent-profiles.md) because it counts a run regardless of outcome,
        // but reads empty for one brief tick after a task remount before its
        // first poll lands; `task.hasOpenableRun` is available immediately
        // from the task row itself (no fetch race) but excludes
        // failed/cancelled runs, so a task whose only run failed would read
        // as "never run" even though the profile is already frozen;
        // `task.runId` only reflects a currently in-flight run and reverts
        // to null once it settles. ORing all three means any one of them
        // proving a run happened is enough.
        hasRun={runs.length > 0 || task.hasOpenableRun || task.runId != null}
      />
      )}

      {/* The Terminal tab. Keyed on task id: RunPanelBody itself isn't
          remounted on a task switch (see the `[task.id]` reset effect above),
          so without this key `TerminalsSection`, and the `TerminalView` it
          mounts, would keep the previous task's state and sockets. Keying
          forces a fresh mount per task, and `TerminalView`'s own unmount
          closes the previous task's terminal sockets.

          The key is NAMESPACED (`terminals-…`), never a bare `task.id`: a
          bare key once collided with `BacklogTray`'s when both were siblings,
          and React's keyed reconciliation keeps a single old fiber per key, so
          every re-render mounted a NEW section and never deleted the old one.
          The rule for keyed children here: the key carries the component's
          name. See docs/plans/terminal-section-duplication.md. */}
      {!chat && <TerminalsSection key={`terminals-${task.id}`} task={task} awaitReady={awaitStreamReady} activeRepo={multiRepo ? repoTab : null} visible={panelTab === "terminal"} />}
      </div>

      {/* The task's message queue: what was typed that no turn has read yet, and
          what may not have been delivered (Send again / Dismiss). Main stream only. */}
      {activeStream === "main" && !task.pipelineId && (
        <QueuedMessages
          key={`queued-messages-${task.id}`}
          taskId={task.id}
          enabled={!archived}
          reconnecting={runIsReconnecting(events, latestRun)}
        />
      )}

      {/* Messages backlog — saved drafts to send later. Sits just above the
          composer so the "stash a thought / send it when ready" loop is one
          glance apart. Hidden when empty and on a background-agent (subagent)
          tab — those streams are read-only, so an interactive tray whose "Send
          now" targets the main run would sit contradictorily above the
          read-only footer. On an archived task the tray still renders, but
          view-only (`readOnly`), so saved drafts aren't silently invisible. */}
      {activeStream === "main" && backlogItems.length > 0 && (
        <BacklogTray
          // Keyed on task id so a switch between two tasks that both have
          // backlog items remounts the tray instead of carrying over its
          // internal `editingId` (RunPanelBody itself isn't remounted — see
          // the `[task.id]` reset effect above, which resets everything IT
          // owns but can't reach into a child's local state without this).
          // Namespaced, not a bare `task.id`: `TerminalsSection` above is a
          // keyed sibling in this same children list, and two siblings with
          // one key make React leak the earlier one on every re-render.
          key={`backlog-${task.id}`}
          fileScope={fileScope}
          fileScopes={atScopes}
          items={backlogItems}
          canSend={canSend && !modalPending}
          busy={sending || backlogBusy || routingSlash}
          readOnly={archived}
          startingFolder={chat ? (chat.crew.folders[0]?.path ?? homeDir) : (task.worktreePath ?? task.workdir)}
          opensManager={(item) => {
            const manager = managerSlashOf(extensions, item.text, item.references, shownOwnCommands, shownKnownServers);
            return manager !== null && manager !== "wait";
          }}
          onSend={sendBacklogItem}
          onEdit={editBacklogItem}
          onDelete={removeBacklogItem}
          onMove={moveBacklogItem}
        />
      )}

      {/* Bottom-fixed input. Enabled the moment the task has had at least one
          run — the backend reattaches to the live session if there is one,
          or spawns a fresh one seeded with the previous turn's last response
          when the original session is gone. The button is given the same fixed
          height as the textarea so they baseline together. The whole dock is
          one drop zone so dragging a screenshot anywhere over the input area
          (chips, textarea, send button gap) routes through the same capture
          path. An archived task with a resumable run gets the same composer as
          an idle one — the backend auto-unarchives and rematerializes the
          worktree on send (see the inline hint below); only a genuinely
          non-sendable archived task (no resumable run) falls back to the
          static notice. A pipeline-PARENT task (`task.pipelineId` set) is
          checked first and takes priority over every other branch here —
          the parent itself never runs an agent turn (D9,
          docs/plans/pipelines.md), so there's nothing for a composer to
          talk to regardless of column/archived state. */}
      {task.pipelineId ? (
        <div className="shrink-0 border-t border-border/60 p-2">
          <Notice tone="muted" icon={<Info className="size-3.5" />}>
            This is a pipeline task — open the pipeline view to talk to its steps.
          </Notice>
        </div>
      ) : archived && !canSend ? (
        <div className="shrink-0 border-t border-border/60 p-2">
          <Notice tone="muted" icon={<Info className="size-3.5" />}>
            {chat ? "This project is archived. Restore it in Settings to go on." : "This task is archived. Unarchive it to interact."}
          </Notice>
        </div>
      ) : activeStream !== "main" ? (
        // Background-agent streams are read-only — you can watch them but not
        // talk to them. Switch back to Main to send a message.
        <div className="shrink-0 border-t border-border/60 p-2">
          <Notice
            tone="muted"
            icon={<Eye className="size-3.5" />}
            action={
              <Button type="button" variant="secondary" size="sm" onClick={() => setActiveStream("main")}>
                Back to Main
              </Button>
            }
          >
            Viewing a background agent — read-only. Switch back to Main to send a message.
          </Notice>
        </div>
      ) : (
        <div
          className={cn(
            "relative shrink-0 space-y-1.5 border-t border-border/60 p-2",
            sendDragging && "ring-2 ring-inset ring-primary",
            chat && "px-5 pb-3",
          )}
          onDragOver={onSendDragOver}
          onDragLeave={onSendDragLeave}
          onDrop={onSendDrop}
          data-dictation-scope=""
        >
          <PromptComposer
            value={input}
            onChange={onComposerChange}
            onTextInserted={noteTextInserted}
            agent={task.agent}
            references={sendRefs}
            onReferencesChange={(refs) => (showsTask(task.id) ? setSendRefs(refs) : void notAttached(refs.filter((r) => !sendRefsRef.current.includes(r))))}
            setReferences={setSendRefs}
            textareaRef={sendRef}
            capture={capture}
            fileScope={fileScope}
            fileScopes={atScopes}
            // Unprefixed `@tokens` resolve at the workspace root (the agent's
            // cwd), which the per-repository listing can't see — stat that
            // root before warning they won't resolve.
            workspaceRoot={multiRepo ? (task.worktreePath ?? task.workdir) : null}
            // A column transition = a run settled (or started): the agent may
            // have just written files while focus never left the composer —
            // retrigger the listing fetch (see the prop's doc).
            fileScopeRefreshToken={task.column}
            // A multi-repository listing is one request per repository: hold
            // it until THIS task's event stream is ready. Bound to `task.id`
            // because the composer's effects run before this body's reset
            // effect on a switch (same reason as `TerminalsSection`).
            awaitReady={() => awaitStreamReady(task.id)}
            // Pass the hoisted results down (see the comment above
            // `capabilities`'s declaration) so this dock's remounts don't
            // refire the composer's own internal fetches.
            capabilities={composerCapabilities}
            savedPrompts={savedPromptsState}
            // The picker gave the focus to its own button, which stays.
            onManageExtensions={claudeTask ? () => openClaudeExt({ scope: { task: task.id } }) : undefined}
            // The dock's own wrapper above already gives every child
            // `space-y-1.5` (it used to be one flat list of siblings); both
            // spacing props here flatten the composer's default two-tier
            // (space-y-3 outer / space-y-1 inner) spacing back down to that
            // same single value so nesting the composer doesn't change any
            // gap.
            className={cn("space-y-1.5", chat && "mx-auto w-full max-w-3xl")}
            innerClassName="space-y-1.5"
            placement="above"
            label={null}
            // The toolbar row (Extensions picker, the actions, and Send at its
            // end) is always rendered: Send moved into it, and "Save for
            // later" / Resolve Conflicts keep appearing in it as before.
            actions={
              <>
                {/* Backlog mutations are frozen server-side while archived
                    (`backlogGuard`) — only Send (which auto-unarchives) is
                    offered on an archived task. */}
                {!archived && (messageText.trim() || sendRefs.length > 0) && (
                  <Button
                    size="sm"
                    variant="ghost"
                    data-dictation-submit="save"
                    onClick={() => void saveForLater()}
                    disabled={sending || backlogBusy}
                    title="Save this message to the backlog to send later — without sending it now."
                  >
                    <BookmarkPlus className="mr-1 size-3.5" aria-hidden /> Save for later
                  </Button>
                )}
                {/* Commit & push keys on live git state (uncommitted changes or
                    unpushed commits), not run status — see
                    `shouldOfferCommitPushForTask`. For a multi task the prompt
                    is aggregate, so ANY repository having work offers the chip
                    (gating on the selected tab hid it when a sibling was dirty).
                    Can surface even mid-run (a background agent dirtied the tree).
                    Hidden while `!canSend` — e.g. an imported session still
                    importing, or whose import failed — since the send would be refused. */}
                {canSend && shouldOfferCommitPushForTask(gitStatus) && !sending && (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => void sendCommitPush()}
                    title="Ask the agent to commit the working-tree changes, push the current branch to origin, and reply with the base branch, a link that opens the PR against it, and a PR title and description in copyable code blocks."
                  >
                    <GitCommit className="mr-1 size-3.5" aria-hidden /> Commit &amp; push
                  </Button>
                )}
                {/* Offered once the branch is pushed and synced with its
                    remote (git-state-only, same convention as Commit & push
                    above). Requires a head branch to PR *from* — either
                    agetor's own worktree branch, or (isolation:"none", where
                    `task.branch` is NULL by construction) the workdir's live
                    checked-out branch as long as it isn't the repo default,
                    which would degenerate to base == head. See
                    `prHeadBranch`. Gone once a PR exists (the durable
                    "View PR" link lives in the panel header). The click plans the live head
                    only (`buildPrPlan`): the proposal is read and its base chosen
                    there, not per event flush — the stream can be long. */}
                {canSend && !sending && showCreateAllPrs && (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => setCreatePrsOpen(true)}
                    disabled={allPrsBusy}
                    title="Open one pull request per branch that doesn't have one yet. You review each title, description and base branch before anything is created."
                    data-testid="create-all-prs"
                  >
                    <GitPullRequest className="mr-1 size-3.5" aria-hidden /> {allPrsBusy ? "Creating PRs…" : "Create all PRs"}
                  </Button>
                )}
                {prHead != null && !livePr(scopePrs, [prHead]) && shouldOfferOpenPr(activeGitStatus) && !sending && (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={chipBusy}
                    onClick={() => void openCreatePrChip()}
                    title="Create a pull request for this task's branch — prefilled from the agent's proposal and targeting the branch the task started from"
                  >
                    {chipBusy ? <Loader2 className="mr-1 size-3.5 animate-spin" aria-hidden /> : <GitPullRequest className="mr-1 size-3.5" aria-hidden />} Create PR
                  </Button>
                )}
                {/* Post-PR counterpart to "Open PR" above: offered once the
                    task's PR reports merge conflicts. Gated on `!archived`
                    (the server silently auto-unarchives on other mutations,
                    but this button must not act as though it were live on a
                    frozen task — an archived-but-`canSend` task DOES render
                    this dock, so the clause is live, not dead code). The
                    composer dock as a whole already excludes subagent tabs
                    (`activeStream !== "main"` renders a read-only footer
                    instead), so no separate check is needed here. Rendered
                    even when `!canSend` (see `showResolveConflicts` above) —
                    disabled, with a tooltip explaining why. */}
                {showResolveConflicts && (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => void sendResolveConflicts()}
                    disabled={!canSend || modalPending || sending || backlogBusy || resolvingConflicts || resolveConflictsSent}
                    title={
                      !canSend
                        ? "Start the task before asking the agent to resolve conflicts"
                        : modalPending
                          ? "Answer the pending prompt before sending another message"
                          : resolveConflictsSent
                            ? "Already sent — waiting for the agent to pick it up"
                            : sending || backlogBusy || resolvingConflicts
                              ? "A message is already being sent"
                              : "Ask the agent to merge the base branch and resolve the reported conflicts"
                    }
                  >
                    <GitMerge className="mr-1 size-3.5" aria-hidden /> {resolveConflictsSent ? "Sent to agent" : "Resolve Conflicts"}
                  </Button>
                )}
              </>
            }
            // Archived-but-sendable: the task has a resumable run, so the
            // composer is fully live — but sending here has a side effect
            // (auto-unarchive + worktree restore) that a non-archived idle
            // task doesn't have, so call it out inline rather than silently.
            notice={
              archived && (
                <p className="text-3xs text-muted-foreground">
                  Sending will unarchive this task and restore its worktree.
                </p>
              )
            }
            // Always available: refs can be attached to a draft you're only
            // stashing, before the task has ever run.
            referencesVariant="inline"
            referencesPosition="before"
            startingFolder={chat ? (chat.crew.folders[0]?.path ?? homeDir) : (task.worktreePath ?? task.workdir)}
            inputAdornment={
              <MessageHistoryPicker
                taskId={task.id}
                // Deliberately mirrors the textarea's own disabled condition
                // (not `!canSend`/`modalPending`) — composing is decoupled
                // from sending, so the history trigger stays usable before
                // the first run and while a native prompt is pending.
                disabled={sending || backlogBusy}
                onPick={(text) => {
                  noteTextInserted();
                  setInput(text);
                  requestAnimationFrame(() => {
                    const el = sendRef.current;
                    if (!el) return;
                    // Pin the caret to the end of the inserted text, and do it
                    // BEFORE focus() — SlashAutocomplete syncs its tracked
                    // caret on the native `focus` event, so focusing first
                    // reads the stale prior offset, which can land inside a
                    // `/command` token and pop SlashAutocomplete (whose
                    // keydown handler then swallows the next Enter). Same fix
                    // as ExtensionPicker's `insert` (commit bcf0d07).
                    el.setSelectionRange(text.length, text.length);
                    el.focus();
                  });
                }}
                className="absolute right-1.5 top-1.5 z-10"
              />
            }
            // The Send button lives at the END of the toolbar row, beside the
            // actions (it used to be a tall side button). The toolbar row is
            // therefore always rendered. Enter, Shift+Enter and Cmd/Ctrl+Enter
            // keep their meaning: see `onKeyDown` below, which is unchanged.
            toolbarEnd={
              // Distinguish "live session exists" from "needs resume" — not
              // "turn in flight". `liveRunId` (task.runId) stays set while the
              // session is alive (including between turns) and is only
              // null once the session is gone (orphan-reconciled), which is the
              // resume path. Keying off `canControl` here would mislabel the
              // common "session alive, no turn in flight" state as a resume.
              <Tooltip
                align="end"
                side="top"
                className="shrink-0"
                label={managerSlash === "wait"
                  ? ACCOUNTS_LOADING_HINT
                  : managerSlash
                  ? "Open the extensions manager — Enter"
                  : shownOwnRun
                  ? `${shownOwnRun.own} — Enter`
                  : chat
                  ? "Send — Enter · Shift+Enter for a new line"
                  : `${liveRunId ? "Send to the live agent" : "Resume the conversation with this message"} — Enter · Shift+Enter for a new line`}
              >
                <Button
                  data-dictation-submit="send"
                  onClick={() => void send()}
                  disabled={sending || backlogBusy || routingSlash || (!managerSlash && (!canSend || composerWaits || (!messageText.trim() && sendRefs.length === 0 && !dictatingMessage)))}
                  aria-label="Send"
                  className="shrink-0 gap-1.5 px-3"
                >
                  <Send className="size-4" aria-hidden />
                  <span>Send</span>
                </Button>
              </Tooltip>
            }
            aboveInput={<ReplyCards replies={sendReplies} turnedDown={composerWaits ? [] : talkedAbout.map((it) => it.id)} readsLater={!READS_WHILE_WORKING.has(kind)} disabled={sending || backlogBusy} onRemove={handleRemoveReply} />}
            textareaAriaLabel="Message"
            // The mic sits bottom-right of the box and the history trigger top-
            // right (`inputAdornment`): a 64 px box fits both, and the
            // dictated textarea's own `pr-10` clears them for the text.
            dictation={sendDictation}
            rows={2}
            textareaClassName="h-16 min-h-0 w-full resize-none pr-8 text-sm"
            textareaTestId="send-textarea"
            placeholder={
              modalPending && composerWaits
                ? "Answer the prompt above — or type a message and Save it for later."
                : claudeCardOpen && talkedAbout.length < holdingCards
                ? "Answer the prompt above — a message you send now waits in the queue until you do."
                : importedSession?.kind === "opencode" && importedSession.status === "importing"
                ? "OpenCode history is still importing — type a message and Save it for later."
                : importedSession?.kind === "opencode" && importedSession.status === "failed"
                ? "OpenCode history didn't import — retry it above, or type a message and Save it for later."
                : sendReplies.some((r) => r.card !== undefined)
                ? "What do you want to say or ask about it?"
                : chat && canSend
                ? task.column === "running"
                  ? "It is working. Your message is added to what it is doing."
                  : "Write to the orchestrator. Type / for commands, @ for files."
                : canSend
                ? task.column === "running"
                  ? "Agent is working — your message will be added to the current turn. Type / for commands, @ for files."
                  : task.column === "blocked"
                    ? "Answer the question, or send any follow-up. Type / for commands, @ for files."
                    : "Send a message — resumes the conversation in a fresh session. Type / for commands, @ for files."
                // `!canSend` covers two states: never run, and "ran but has
                // no resumable session" (a codex task whose run_id was
                // cleared — claude falls back to its newest run). Don't
                // claim "not running yet" in the latter.
                : runs.length > 0
                  ? "No live session to send to — save this message for later, or re-run the task."
                  : "Not running yet — type a message and Save it for later, ready to send once the task runs."
            }
            // Typing is allowed in every state the composer renders, even
            // when we can't send: that's the point of "Save for later".
            // Sending is gated separately — the Send button below plus the
            // `canSend` / `modalPending` guards inside `send()` — so a
            // message can never be delivered behind a live modal. Note: the
            // composer internally also disables its Extensions picker on
            // `!workdir.trim()`, a condition this dock's old inline JSX
            // never checked (`task.workdir` is required at task-create
            // time, so it's always non-empty here) — a known, deliberate
            // no-op delta from the migration, not a behavior change.
            disabled={sending || backlogBusy}
            onKeyDown={(e) => {
              // Enter to send; Shift+Enter for a newline. SlashAutocomplete
              // attaches a native keydown listener that calls preventDefault
              // when it picks a suggestion — bail here so we don't *also*
              // send the message in the same keystroke. React fires the
              // synthetic handler even when the native default was
              // prevented; `defaultPrevented` is the discriminator.
              if (e.defaultPrevented) return;
              // The Enter that confirms an input-method word is the method's: it must not send the words held at its compositionend (R7-S4).
              if (e.key === "Enter" && !e.shiftKey && !isImeKey(e)) {
                e.preventDefault();
                // The field is typable in states we can't send from (before
                // the first run, or while a prompt is pending). Swallowing
                // Enter there would be a dead key, so it does the thing the
                // user means: stash the draft. `send()` guards both states
                // too, so this is the only place that decides. Archived
                // tasks can't stash drafts (server freezes the backlog) —
                // swallow Enter instead of surfacing a 400. A manager
                // command goes first: `send()` opens the manager with it.
                const action = composerEnterAction({ manager: enterManagerSlash(extensions, messageText, sendRefs, shownOwnCommands), canSend, modalPending: composerWaits, archived });
                if (action === "save") void saveForLater();
                else if (action !== "nothing") void send();
              }
            }}
            hint={routingSlash ? LOOKING_UP_HINT : sendHint}
            // Keeps this dock's hint paragraph's rendered class list
            // byte-identical to before `hintClassName` existed on
            // `PromptComposer` (see that prop's doc).
            hintClassName="mt-1"
          />
        </div>
      )}
      {/* Same gate as the composer dock above (`archived && !canSend` ? static
          notice, `activeStream !== "main"` ? read-only footer, else the live
          composer) — the reply box only makes sense where there's an
          editable composer to add to. `position: fixed`, so it doesn't
          need to live inside the composer's own JSX branch. `disabled` mirrors
          how ExtensionPicker/MessageHistoryPicker/Save-for-later gate
          themselves (`sending || backlogBusy`) — a quote clicked while a send
          is in flight would otherwise get wiped by the resolving
          `setInput("")` + `clearTaskDraft`. */}
      {!task.pipelineId && !(archived && !canSend) && activeStream === "main" && (
        <QuoteSelectionButton
          key={`reply-box-${task.id}`}
          containerRef={logRef}
          disabled={sending || backlogBusy}
          hidden={!open || panelTab !== "conversation"}
          canSendNow={canSend && !modalPending}
          projectWords={sendProjectWords}
          onQuote={handleQuote}
          onAddReply={handleAddReply}
          onSendReply={sendReplyNow}
        />
      )}
      {/* Keyed by plan id (stable across in-place status/edit updates as
          `plans` refreshes from the poll or a mutation's returned Task) so
          the dialog's internal text/mode state resets on genuine plan
          switches but survives its own plan being updated in place.
          Namespaced (`plan-…`) like the other two keyed children of this
          fragment (`TerminalsSection`, `BacklogTray`): no two children here
          may ever share a key — see the comment on `TerminalsSection`. */}
      {openPlan && (
        <PlanDialog
          key={`plan-${openPlan.id}`}
          task={task}
          plan={openPlan}
          agentKind={kind}
          onClose={() => setPlanDialogId(null)}
          onPlanUpdated={(updated) => setPlans(updated.plans)}
          onChat={canChatAbout ? () => {
            // The card that asks for the approval of this very plan is the one that is talked about.
            const asks = openPlan.status === "pending" ? interactions.find((it) => it.kind === "tmux_prompt" && CLAUDE_PLAN_PROMPT_RE.test(it.paneText)) : undefined;
            chatAbout(asks?.id ?? `plan:${openPlan.id}`, planQuote(openPlan));
          } : undefined}
        />
      )}
      {/* The Create-all-PRs confirm list. Keyed per task so a switch starts a
          fresh plan; namespaced like the other keyed children of this fragment
          (`plan-…`, `backlog-…`): no two children may share a key. */}
      <CreatePrsDialog
        key={`create-prs-dialog-${task.id}`}
        open={createPrsOpen}
        task={task}
        events={events}
        gitStatus={gitStatus}
        onClose={() => setCreatePrsOpen(false)}
        onPrsStamped={onPrsStamped}
      />
      {/* The header's PR picker for a task with several PRs. Portaled to
          `document.body` by the primitive (this panel's `<aside>` is
          transformed, which would rebase a `fixed` overlay onto itself). */}
      <ContextMenu
        open={prMenu !== null}
        x={prMenu?.x ?? 0}
        y={prMenu?.y ?? 0}
        label="Pull requests"
        testId="run-panel-pr-menu"
        onClose={() => setPrMenu(null)}
        items={prMenuItems}
      />
    </>
  );
}

/** Shared styling for the compact icon buttons in a backlog item's action row. */
const BACKLOG_ICON_BTN =
  "rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground "
  + "disabled:pointer-events-none disabled:opacity-40";

/**
 * The messages-backlog tray: a list of saved, not-yet-sent drafts shown just
 * above the composer. Purely presentational — all mutations are handed back to
 * RunPanelBody, which owns the optimistic state and the API calls. Manages
 * which item is currently in inline-edit mode, plus the collapsed/expanded view
 * state of the tray itself (view state only — the same kind of local UI state as
 * `editingId`, so the tray stays presentational).
 *
 * The whole header is one disclosure `<button>`: a large saved-drafts backlog
 * can otherwise eat the transcript's height, so collapsing just the list hands
 * it back. Default expanded and session-only (no persistence), matching the
 * house collapse idiom (`CompactionSummaryBlock`). Collapse is blocked while a
 * row is inline-editing so an unsaved edit can never be discarded.
 */
export function BacklogTray({
  fileScope,
  fileScopes,
  items,
  canSend,
  busy,
  readOnly,
  startingFolder,
  opensManager,
  onSend,
  onEdit,
  onDelete,
  onMove,
}: {
  /** The task's `@`-listing scope (same object the send composer uses) —
   *  threaded into each row's inline editor for popover + highlight parity.
   *  Display/suggestion layer only; expansion stays server-side. */
  fileScope?: FileScope | null;
  /** Every repository scope for a multi-repository task (issue #291) —
   *  mirrors the send composer's merged, `<name>/…`-prefixed listing so a
   *  saved draft's `@` editor sees the same files it will send. */
  fileScopes?: NamedFileScope[] | null;
  items: BacklogMessage[];
  /** Whether "Send now" is available (task has a resumable run and no pending prompt). */
  canSend: boolean;
  /** A send / backlog mutation is in flight — disables destructive actions. */
  busy: boolean;
  /** View-only mode (archived task): render the drafts but strip every
   *  mutation affordance, since the server freezes backlog edits on archived
   *  tasks. The drafts stay visible so they aren't silently hidden. */
  readOnly: boolean;
  startingFolder: string;
  /** Whether "sending" a message opens the extensions manager, which needs no session to send to. */
  opensManager: (item: BacklogMessage) => boolean;
  onSend: (item: BacklogMessage) => void;
  onEdit: (
    itemId: string,
    patch: { text?: string; references?: TaskReference[] },
  ) => void | Promise<void>;
  onDelete: (itemId: string) => void;
  onMove: (itemId: string, dir: -1 | 1) => void;
}) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const listId = useId();
  const hintId = useId();
  // Block collapse only while a live editor is actually on screen: the tray is
  // expanded, the task isn't read-only (BacklogItemRow's own `editing &&
  // !readOnly` gate), and the edited draft still exists. A bare
  // `editingId !== null` is not enough: a stale editor id — archived mid-edit,
  // or a draft deleted from under it — must never arm this guard, or a
  // collapsed tray could be left with the only control that could widen it
  // disabled.
  const editorVisible =
    !collapsed
    && !readOnly
    && editingId !== null
    && items.some((item) => item.id === editingId);
  const collapseBlocked = editorVisible;
  // Forget an editor id that can no longer render an editor — archived task,
  // or draft deleted from under it. Beyond keeping the guard honest, this
  // stops a later unarchive from silently reopening an editor whose unsaved
  // text was already dropped when the row went read-only.
  useEffect(() => {
    if (editingId === null) return;
    if (!readOnly && items.some((item) => item.id === editingId)) return;
    setEditingId(null);
  }, [editingId, items, readOnly]);
  return (
    <div
      data-testid="backlog-tray"
      data-state={collapsed ? "collapsed" : "expanded"}
      className="shrink-0 border-t border-border/60"
    >
      <button
        type="button"
        data-testid="backlog-toggle"
        onClick={() => {
          if (!collapseBlocked) setCollapsed((c) => !c);
        }}
        aria-expanded={!collapsed}
        // A stable action name plus the count. Without `aria-label` the
        // accessible name is the whole text content (icon, "Backlog", count,
        // hint), so the blocked hint "save or cancel your edit first" would
        // make every role-based "Cancel" lookup in the panel ambiguous. The
        // hint stays exposed as the description below, and the count is part
        // of the name so screen readers still hear how many drafts are saved.
        aria-label={`${collapsed ? "Expand" : "Collapse"} backlog, ${items.length} ${items.length === 1 ? "saved message" : "saved messages"}`}
        aria-describedby={hintId}
        // Only when the list is actually rendered: an `aria-controls` pointing
        // at an unmounted id is a dangling reference (same rule as
        // `info-tip.tsx`). The disclosure relationship is meaningless while
        // collapsed anyway — the list is unmounted, not hidden.
        aria-controls={collapsed ? undefined : listId}
        aria-disabled={collapseBlocked || undefined}
        title={collapseBlocked ? "Save or cancel your edit first" : collapsed ? "Expand backlog" : "Collapse backlog"}
        className={cn(
          "flex w-full items-center gap-1.5 px-3 pb-1 pt-2 text-left text-[11px] font-medium text-muted-foreground transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
          // No hover affordance while blocked: the header is intentionally
          // inert, so a hover highlight would advertise a click that no-ops.
          !collapseBlocked && "hover:bg-muted/40",
          collapseBlocked && "cursor-not-allowed opacity-60",
        )}
      >
        <ChevronRight
          data-testid="backlog-chevron"
          className={cn("size-3.5 shrink-0 transition-transform", !collapsed && "rotate-90")}
          aria-hidden
        />
        <ClipboardList className="size-3.5 shrink-0" />
        <span className="shrink-0">Backlog</span>
        <span className="shrink-0 rounded bg-muted px-1 text-[10px]">{items.length}</span>
        <span id={hintId} className="ml-1 min-w-0 truncate font-normal text-muted-foreground/70">
          {collapseBlocked
            ? "save or cancel your edit first"
            : collapsed
              ? "saved messages — expand to review"
              : readOnly
                ? "saved messages — unarchive the task to edit or send"
                : "saved messages — send when you're ready"}
        </span>
      </button>
      {!collapsed && (
        // Grow the window while a row is being edited: the inline editor is
        // ~140px tall, so under the resting max-h-40 (160px) its Save/Cancel row
        // would be clipped below the fold whenever another draft sits above it —
        // which reads as "there is no save button".
        <div
          id={listId}
          data-testid="backlog-list"
          className={cn(
            "space-y-1 overflow-y-auto px-2 pb-2",
            editorVisible ? "max-h-72" : "max-h-40",
          )}
        >
          {items.map((item, i) => (
            <BacklogItemRow
              key={item.id}
              item={item}
              index={i}
              total={items.length}
              canSend={canSend}
              busy={busy}
              readOnly={readOnly}
              editing={editorVisible && editingId === item.id}
              fileScope={fileScope}
              fileScopes={fileScopes}
              startingFolder={startingFolder}
              onStartEdit={() => setEditingId(item.id)}
              onCancelEdit={() => setEditingId(null)}
              onSaveEdit={async (patch) => {
                await onEdit(item.id, patch);
                setEditingId(null);
              }}
              opensManager={opensManager(item)}
              onSend={() => onSend(item)}
              onDelete={() => onDelete(item.id)}
              onMove={(dir) => onMove(item.id, dir)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/** One saved draft: a read-only row with hover actions, or an inline editor
 *  (textarea + references picker) when `editing` is true. */
function BacklogItemRow({
  fileScope,
  fileScopes,
  item,
  index,
  total,
  canSend,
  busy,
  readOnly,
  editing,
  startingFolder,
  onStartEdit,
  onCancelEdit,
  onSaveEdit,
  opensManager,
  onSend,
  onDelete,
  onMove,
}: {
  fileScope?: FileScope | null;
  fileScopes?: NamedFileScope[] | null;
  item: BacklogMessage;
  index: number;
  total: number;
  canSend: boolean;
  busy: boolean;
  readOnly: boolean;
  editing: boolean;
  startingFolder: string;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onSaveEdit: (patch: { text: string; references: TaskReference[] }) => Promise<void> | void;
  opensManager: boolean;
  onSend: () => void;
  onDelete: () => void;
  onMove: (dir: -1 | 1) => void;
}) {
  const [draft, setDraft] = useState(item.text);
  const [draftRefs, setDraftRefs] = useState<TaskReference[]>(item.references);
  const actionsRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  // `@` popover + highlight for the inline editor — scope gated on `editing`
  // so a tray full of closed rows fetches nothing (the module-level cache is
  // shared with the send composer anyway, so entering edit mode is a cache
  // hit in practice). Multi-repository tasks use the same merged, prefixed
  // listing as the send composer (issue #291), so a draft's `@` editor can
  // reference any repository instead of only the active tab's. Expansion
  // still happens server-side on send; this is the suggestion/validation
  // layer only, same as every other composer.
  // Named scopes are passed only for a multi task (one entry for a multi task
  // left with one repository), so their presence, not a count, decides.
  const multiScopes = multiScopesOrNull(fileScopes);
  const singleScopeFiles = useProjectFiles(editing && !readOnly ? (fileScope ?? null) : null);
  const multiScopeFiles = useProjectFileScopes(editing && !readOnly ? multiScopes : null);
  const projectFiles = multiScopes ? multiScopeFiles : singleScopeFiles;
  const hasFileScope = multiScopes
    ? multiScopes.every((s) => !!s.dir)
    : !!fileScope?.dir;
  // Re-seed the edit form only when we *enter* edit mode. We deliberately do
  // NOT depend on `item.text` / `item.references`: the 2s task poll rebuilds
  // `task.backlog` into fresh objects (new array references) on every tick, so
  // depending on them would re-run this effect every poll and clobber the
  // user's in-progress edit back to the saved value. The row is keyed by
  // `item.id`, so `useState` already seeds the initial value on mount.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (editing) {
      setDraft(item.text);
      setDraftRefs(item.references);
      // The editor expands the row well past what was visible before the
      // click. Anchor the scroll on the Save/Cancel row — the form's last
      // element — so the buttons are revealed even when the form itself is
      // taller than the tray's scroll window (many reference chips).
      actionsRef.current?.scrollIntoView({ block: "nearest" });
    }
  }, [editing]);

  // A dictated transcript for this editor: the sink keeps the text when the
  // editor element is swapped out while it is being transcribed. Registered
  // only while the editor is open — once it is closed there is nowhere to put
  // the text and the controller says so (docs/plans/agetor-whisper.md §7.2).
  const dictationSinkId = `backlog-edit:${item.id}`;
  useEffect(() => {
    if (!editing || readOnly) return;
    return registerSink(dictationSinkId, (text) => {
      if (text.trim()) setDraft((cur) => cur + formatTranscript(text, "prose", cur));
    });
  }, [editing, readOnly, dictationSinkId]);
  // Save writes the edit and closes the editor after an await: words dictated
  // meanwhile would be inserted and then thrown away with the editor, so the
  // whole save is a tracked submit and they wait for it (R-M2). Once the editor
  // has closed they go behind a Copy button instead of vanishing.
  const submitScope = useSubmitScope();
  const saveEdit = () => submitScope.track(async () => {
    await onSaveEdit({ text: draft.trim(), references: draftRefs });
  }, [dictationSinkId]);

  // `readOnly` wins over `editing` — an archived task can never open the editor
  // (the Edit button is hidden), but guard here too so a stale `editingId` from
  // just before an archive can't strand the row in an uncommittable form.
  if (editing && !readOnly) {
    const canSave = draft.trim().length > 0 || draftRefs.length > 0;
    return (
      <div ref={submitScope.ref} className="space-y-1.5 rounded-md border border-border/60 bg-background/50 p-2">
        {/* Backdrop first, `relative` on the textarea — DOM order decides the
            paint, see AtHighlightBackdrop's doc. Popover anchors above (the
            tray sits at the panel's bottom edge). */}
        <div className="relative">
          {hasFileScope && (
            <AtHighlightBackdrop textareaRef={editorRef} value={draft} validPaths={projectFiles.validPaths} />
          )}
          <Textarea
            ref={editorRef}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={2}
            autoFocus
            className="relative min-h-0 w-full resize-none text-xs"
            dictate={{ kind: "prose", sinkId: dictationSinkId }}
          />
          {hasFileScope && (
            <AtFileAutocomplete
              entries={projectFiles.entries}
              truncated={projectFiles.truncated}
              error={projectFiles.error}
              value={draft}
              onChange={setDraft}
              textareaRef={editorRef}
              placement="above"
              fileScope={fileScope}
              fileScopes={multiScopes}
            />
          )}
        </div>
        <ReferencesPicker
          variant="inline"
          refs={draftRefs}
          onChange={setDraftRefs}
          startingFolder={startingFolder}
        />
        <div ref={actionsRef} className="flex items-center justify-end gap-1.5">
          <Button size="sm" variant="ghost" onClick={onCancelEdit}>
            Cancel
          </Button>
          <Button
            size="sm"
            disabled={!canSave || busy}
            onClick={() => void saveEdit()}
          >
            <Check className="mr-1 size-3" /> Save
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="group flex items-start gap-2 rounded-md border border-transparent px-2 py-1.5 hover:border-border/60 hover:bg-background/40">
      <div className="min-w-0 flex-1">
        <p className="line-clamp-3 whitespace-pre-wrap break-words text-xs text-foreground/90">
          {item.text || (
            <span className="italic text-muted-foreground">(references only)</span>
          )}
        </p>
        {item.references.length > 0 && (
          <div className="mt-1 flex flex-wrap gap-1">
            {item.references.map((r) => {
              const Icon = iconForRef(r);
              return (
                <span
                  key={r.path}
                  title={r.path}
                  className="inline-flex items-center gap-1 rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground"
                >
                  <Icon className="size-3 shrink-0 opacity-70" />
                  {refBasename(r.path)}{r.isDirectory ? "/" : ""}
                </span>
              );
            })}
          </div>
        )}
      </div>
      {!readOnly && (
        <div className="flex shrink-0 items-center gap-0.5 opacity-60 transition-opacity group-hover:opacity-100">
          <Tooltip align="end" side="top" label="Move up">
            <button
              type="button"
              className={BACKLOG_ICON_BTN}
              disabled={index === 0 || busy}
              onClick={() => onMove(-1)}
              aria-label="Move up"
            >
              <ArrowUp className="size-3.5" />
            </button>
          </Tooltip>
          <Tooltip align="end" side="top" label="Move down">
            <button
              type="button"
              className={BACKLOG_ICON_BTN}
              disabled={index === total - 1 || busy}
              onClick={() => onMove(1)}
              aria-label="Move down"
            >
              <ArrowDown className="size-3.5" />
            </button>
          </Tooltip>
          <Tooltip align="end" side="top" label="Edit">
            <button
              type="button"
              className={BACKLOG_ICON_BTN}
              // A message on its way is used up when it arrives, and an edit begun meanwhile with it.
              disabled={busy}
              onClick={onStartEdit}
              aria-label="Edit"
            >
              <FilePenLine className="size-3.5" />
            </button>
          </Tooltip>
          {/* `canSend` here is the parent's `canSend && !modalPending`, so it
              goes false for two different reasons — no live/resumable session,
              or a prompt is waiting. Keep the copy true for both. */}
          <Tooltip
            align="end"
            side="top"
            label={
              opensManager
                ? "Open the extensions manager"
                : canSend
                ? "Send now"
                : "Can't send right now — run the task, or answer the pending prompt first"
            }
          >
            <button
              type="button"
              className={BACKLOG_ICON_BTN}
              disabled={!(canSend || opensManager) || busy}
              onClick={onSend}
              aria-label={opensManager ? "Open the extensions manager" : "Send now"}
            >
              {opensManager ? <Blocks className="size-3.5" /> : <Send className="size-3.5" />}
            </button>
          </Tooltip>
          <Tooltip align="end" side="top" label="Delete">
            <button
              type="button"
              className={cn(BACKLOG_ICON_BTN, "hover:bg-destructive/10 hover:text-destructive")}
              disabled={busy}
              onClick={onDelete}
              aria-label="Delete"
            >
              <Trash2 className="size-3.5" />
            </button>
          </Tooltip>
        </div>
      )}
    </div>
  );
}

/**
 * Read-only tab strip for switching the log between the task's own (Main)
 * agent stream and each background/sub agent it has spawned. Shown only while
 * background agents are active (see `showSubagentTabs`). The Main tab is always
 * first and visually emphasised — it's the one stream you can actually talk to;
 * the background tabs are watch-only, and the running ones sort directly after
 * Main (see `sortSubagentTabs`). A running agent shows a pulsing green dot,
 * a finished one a check.
 */
export function SubagentTab({ s, selected, onSelect }: { s: Subagent; selected: boolean; onSelect: (id: string) => void }) {
  // Background shells always carry agentType "shell", which reads as a
  // redundant label right next to the Terminal glyph below when there's no
  // description to pair it with — prefer a more descriptive fallback for
  // that row kind.
  const label = s.parentKind === "bg_session" ? "background shell" : (s.agentType ?? "agent");
  // An Antigravity launch has one name, stored as both the type and the
  // description: say it once, not "title · title".
  const detail = s.description === label ? null : s.description;
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      data-testid="subagent-tab"
      data-subagent-id={s.id}
      onClick={() => onSelect(s.id)}
      title={s.description ?? label}
      className={cn(
        "flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-[11px] transition-colors",
        selected
          ? "bg-accent text-accent-foreground ring-1 ring-border"
          : "text-muted-foreground hover:bg-muted/40",
      )}
    >
      {/* Nested agents (spawned by another subagent, not the main agent) get a
          depth marker so the hierarchy is legible in a flat strip. */}
      {s.spawnDepth > 1 && <CornerDownRight className="size-3 shrink-0 text-muted-foreground/60" />}
      {s.status === "running" ? (
        <span className="relative inline-flex size-2 shrink-0">
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-success/60 opacity-75" />
          <span className="relative inline-flex size-2 rounded-full bg-success" />
        </span>
      ) : (
        <Check className="size-3 shrink-0 text-muted-foreground" />
      )}
      {/* Background-shell subagents (parentKind "bg_session", agentType "shell")
          get a terminal glyph so they read as distinct from the generic
          Task-tool subagents in a mixed strip. Keyed on parentKind — the
          actual discriminator for "is this a bg shell" — rather than
          agentType, which is just the literal string bg shells happen to
          carry. A Claude Code Monitor (parentKind "monitor") gets its own
          radar glyph for the same reason — its label already reads "monitor"
          via the `agentType ?? "agent"` fallback above, but the icon still
          needs to read as distinct from a plain Task-tool subagent tab. */}
      {s.parentKind === "bg_session" && <Terminal className="size-3 shrink-0 text-muted-foreground" />}
      {s.parentKind === "monitor" && <Radar className="size-3 shrink-0 text-muted-foreground" />}
      <span className="max-w-[10rem] truncate">{label}</span>
      {detail && (
        <span className="max-w-[12rem] truncate text-muted-foreground/70">· {detail}</span>
      )}
    </button>
  );
}

/**
 * The selected stream's log, or what stands in for an empty one. `agy` sends
 * nothing from a subagent (its tab holds only the prompt the subagent was
 * given), so that tab says so under whatever it holds instead of looking
 * unfinished, or waiting for an event that never comes.
 */
export function TranscriptContent({ subagent, empty, children }: {
  /** The subagent whose stream is selected; undefined on Main. */
  subagent: Pick<Subagent, "parentKind"> | undefined;
  empty: boolean;
  children: React.ReactNode;
}) {
  const silent = subagent?.parentKind === "antigravity_subagent";
  return (
    <>
      {!empty && children}
      {silent ? (
        <div className={cn("text-muted-foreground", !empty && "mt-3")} data-testid="subagent-no-output">
          Antigravity reports no output for a subagent. Its result appears in the Main stream.
        </div>
      ) : (
        empty && <div className="text-muted-foreground">Waiting for the first event…</div>
      )}
    </>
  );
}

/**
 * One tab with its Stop button beside it. The button is a sibling of the tab
 * button (never nested in it), and it is there only for a running item the
 * harness can end alone (`canStopSubagentTab`).
 */
export function SubagentTabItem({ s, selected, onSelect, taskId }: {
  s: Subagent;
  selected: boolean;
  onSelect: (id: string) => void;
  taskId: string;
}) {
  return (
    <div role="presentation" className="flex shrink-0 items-center">
      <SubagentTab s={s} selected={selected} onSelect={onSelect} />
      <SubagentStopButton taskId={taskId} subagent={s} />
    </div>
  );
}

function SubagentTabs({
  subagents,
  active,
  onSelect,
  taskId,
}: {
  subagents: Subagent[];
  active: string;
  onSelect: (id: string) => void;
  taskId: string;
}) {
  // Running agents sort first, right after Main, so what's live is always the
  // closest thing to hand (see `sortSubagentTabs`). Then collapse a large
  // fan-out behind a "+N" pill; expanding wraps the strip onto multiple rows
  // rather than forcing a long horizontal scroll. A running or currently-active
  // tab is never hidden (see `splitTabsForOverflow`).
  const [expanded, setExpanded] = useState(false);
  // No useMemo: the 2s poll rebuilds `subagents` into a fresh array every tick,
  // so memoising on it would never hit. The partition is O(n) on a handful.
  const sorted = sortSubagentTabs(subagents);
  const { visible, overflow } = splitTabsForOverflow(sorted, active);
  const shown = expanded ? sorted : visible;

  return (
    <div
      role="tablist"
      aria-label="Agent streams"
      className={cn(
        "flex shrink-0 items-center gap-1 border-b border-border/60 bg-card/40 px-2 py-1.5",
        expanded ? "flex-wrap" : "overflow-x-auto",
      )}
    >
      <button
        type="button"
        role="tab"
        aria-selected={active === "main"}
        onClick={() => onSelect("main")}
        className={cn(
          "flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-[11px] font-medium transition-colors",
          // Main is always emphasised (primary accent) so it reads as the
          // controllable stream even when a background tab is selected.
          active === "main"
            ? "bg-primary/15 text-primary ring-1 ring-primary/40"
            : "text-primary/80 hover:bg-primary/10",
        )}
      >
        <Bot className="size-3" />
        Main
      </button>
      {shown.map((s) => (
        <SubagentTabItem key={s.id} s={s} selected={active === s.id} onSelect={onSelect} taskId={taskId} />
      ))}
      {overflow.length > 0 && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="shrink-0 rounded-md px-2 py-1 text-[11px] text-muted-foreground hover:bg-muted/40"
          title={expanded ? "Collapse background-agent tabs" : `Show ${overflow.length} more background agent${overflow.length === 1 ? "" : "s"}`}
        >
          {expanded ? "Show less" : `+${overflow.length}`}
        </button>
      )}
    </div>
  );
}

/**
 * Read-only summary of the task's run history. The panel below shows a
 * unified, merged stream of every run's events, so the list here doesn't
 * gate the view — it's purely informational. Collapsed: one summary row
 * for the latest run (status, ordinal, time, duration). Expanded: every
 * prior run in reverse-chronological order.
 */
/** Compact `used/size` (+ `· $cost`/`· cost CUR`) chip for a run's merged
 *  usage payload (fx, or cursor's per-turn `result.usage`), rendered beside
 *  the duration/exit chips on a run-summary row. Falls back to a compact `↑in ↓out` per-turn form when
 *  only `turn` is known, and renders nothing at all when neither half is
 *  known (see `fxUsageChipText`). `title` carries the exact numbers —
 *  including any per-turn breakdown — on hover; the visible text is the
 *  abbreviated form. */
function UsageChip({ usage }: { usage: FxUsagePayload }) {
  const text = fxUsageChipText(usage);
  if (text === null) return null;
  return (
    <span className="text-muted-foreground" title={fxUsageTitle(usage)} data-testid="fx-usage-chip">
      {text}
    </span>
  );
}

/** Small muted chip naming the provider fx routed a turn through
 *  (`gateway`/`codex`/`grok`), rendered beside {@link UsageChip} on a run's
 *  summary row. Text is the bare value fx reported — no relabeling, so an
 *  unreleased provider id still renders sensibly. */
function ProviderChip({ provider }: { provider: string }) {
  return (
    <span
      className="inline-block max-w-[10rem] truncate align-bottom text-muted-foreground"
      title="fx provider"
      data-testid="fx-provider-chip"
    >
      {provider}
    </span>
  );
}

/** Small muted chip naming the fx session title (`session_info_update`),
 *  rendered beside {@link ProviderChip} on a run's summary row. Text is the
 *  bare title fx reported — the driver already filters out fx's own
 *  "Untitled session" placeholder before emitting the sentinel. */
function SessionTitleChip({ title }: { title: string }) {
  return (
    <span
      className="inline-block max-w-[14rem] truncate align-bottom text-muted-foreground"
      title="fx session title"
      data-testid="fx-session-title-chip"
    >
      {title}
    </span>
  );
}

const STATUS_PILL_TONE: Record<TaskPanelStatus["tone"], string> = {
  info: "bg-info/15 text-info",
  warning: "bg-warning/15 text-warning",
  success: "bg-success/15 text-success",
  danger: "bg-danger/15 text-danger",
  muted: "bg-muted text-muted-foreground",
};

/** Ticks once a second from `since`; its own state, so the panel body does
 *  not re-render every second. */
function ElapsedSince({ since, className }: { since: number; className?: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return <span className={cn("font-mono tabular-nums", className)}>{formatElapsed(now - since)}</span>;
}

/**
 * The header's status pill: what the task is doing (Running 3m 12s, Waiting
 * for you, Ready for review…), and while it runs, the step of its to-do list
 * the agent is on.
 */
function TaskStatusPill({ status, todo, className, labelClassName, sinceClassName }: {
  status: TaskPanelStatus;
  todo: TodoProgress | null;
  className?: string;
  labelClassName?: string;
  sinceClassName?: string;
}) {
  const step = todo && todo.total > 0 && todo.completed < todo.total
    ? { n: todo.completed + 1, total: todo.total, text: todo.activeForm }
    : null;
  return (
    <div className={cn("flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 pt-1", className)}>
      <span
        data-testid="task-panel-status"
        data-status={status.kind}
        className={cn("inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium", STATUS_PILL_TONE[status.tone])}
      >
        {status.kind === "running" ? (
          <Loader2 className="size-3 animate-spin" aria-hidden />
        ) : (
          <span className="size-1.5 rounded-full bg-current" aria-hidden />
        )}
        <span className={labelClassName}>{status.label}</span>
        {status.since != null && <ElapsedSince since={status.since} className={sinceClassName} />}
      </span>
      {step && (
        <span className="min-w-0 truncate text-xs text-muted-foreground" data-testid="task-panel-step" title={step.text ?? undefined}>
          Step {step.n}/{step.total}{step.text ? `: ${step.text}` : ""}
        </span>
      )}
    </div>
  );
}

/** The panel's tab list (WAI-ARIA tabs: arrow keys move, Home/End jump). */
function TaskPanelTabs({
  tab,
  tabs,
  testsFailed,
  onSelect,
  counts,
  changesDot,
  waiting,
  waitingSaid,
}: {
  tab: TaskPanelTab;
  tabs: readonly TaskPanelTab[];
  testsFailed: boolean;
  onSelect: (tab: TaskPanelTab) => void;
  counts: Partial<Record<TaskPanelTab, number>>;
  /** The checkout has uncommitted or unpushed work. */
  changesDot: boolean;
  /** A card waits on the person, or the extensions' notice has something for
   *  them (marks Conversation, where both are). */
  waiting: boolean;
  /** What waits is already read out where it is: the dot has no words of its own. */
  waitingSaid: boolean;
}) {
  const refs = useRef<Partial<Record<TaskPanelTab, HTMLButtonElement | null>>>({});
  const move = (next: TaskPanelTab) => {
    onSelect(next);
    refs.current[next]?.focus();
  };
  return (
    <div role="tablist" aria-label="Task views" className="flex shrink-0 items-end gap-1 overflow-x-auto border-b border-border/60 px-3" data-testid="task-panel-tabs">
      {tabs.map((t) => {
        const selected = t === tab;
        const count = counts[t];
        return (
          <button
            key={t}
            ref={(el) => { refs.current[t] = el; }}
            type="button"
            role="tab"
            id={`task-panel-tab-${t}`}
            aria-selected={selected}
            aria-controls={`task-panel-tabpanel-${t}`}
            tabIndex={selected ? 0 : -1}
            data-testid={`task-panel-tab-${t}`}
            onClick={() => onSelect(t)}
            onKeyDown={(e) => {
              if (e.key === "ArrowRight") { e.preventDefault(); move(stepTaskPanelTab(tabs, t, 1)); }
              else if (e.key === "ArrowLeft") { e.preventDefault(); move(stepTaskPanelTab(tabs, t, -1)); }
              else if (e.key === "Home") { e.preventDefault(); move(tabs[0]!); }
              else if (e.key === "End") { e.preventDefault(); move(tabs.at(-1)!); }
            }}
            className={cn(
              "relative -mb-px inline-flex shrink-0 items-center gap-1.5 border-b-2 px-2 py-2 text-xs font-medium outline-none transition-colors",
              "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1",
              selected ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {TASK_PANEL_TAB_LABEL[t]}
            {t === "conversation" && waiting && (
              <span className="size-1.5 rounded-full bg-warning" data-testid="task-panel-waiting-dot" {...(waitingSaid ? { "aria-hidden": true } : { "aria-label": "waiting for you" })} />
            )}
            {t === "changes" && changesDot && (
              <span className="size-1.5 rounded-full bg-warning" aria-label="uncommitted or unpushed work" />
            )}
            {t === "tests" && testsFailed && <span className="size-1.5 rounded-full bg-danger" aria-label="a test failed" />}
            {count != null && count > 0 && (
              <span className="rounded-full bg-muted px-1.5 font-mono text-[10px] text-muted-foreground">{count}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

function RunOriginBadges({ run }: { run: Run }) {
  return (
    <>
      {run.origin === "continuation" && (
        <Badge
          variant="secondary"
          className="shrink-0 px-1.5 py-0 text-[9px] uppercase text-muted-foreground"
          title={CONTINUATION_BADGE_TITLE}
        >
          auto
        </Badge>
      )}
      {run.origin === "imported" && (
        <Badge
          variant="secondary"
          data-testid="run-origin-imported"
          className="shrink-0 px-1.5 py-0 text-[9px] uppercase text-muted-foreground"
        >
          Imported
        </Badge>
      )}
      {run.origin === "agent" && (
        <Badge
          variant="secondary"
          data-testid="run-origin-agent"
          className="shrink-0 px-1.5 py-0 text-[9px] uppercase text-muted-foreground"
          title={AGENT_ORIGIN_BADGE_TITLE}
        >
          Started by OpenCode
        </Badge>
      )}
    </>
  );
}

/**
 * The Runs tab: every run of the task, newest first, with its status, origin,
 * start time, duration, exit code and the usage / provider / session chips a
 * harness reports. Used to be a one-line collapsible above the transcript.
 */
function RunsPane({
  runs,
  runsLoaded,
  usageByRun,
  providerByRun,
  titleByRun,
}: {
  runs: Run[];
  /** False until the first `listRuns` for this task has answered. Until then
   *  an empty `runs` means "not fetched yet", not "no runs" — the pane shows
   *  a loading line rather than flashing "No runs yet for this task." over a
   *  task whose runs are simply still loading. */
  runsLoaded: boolean;
  usageByRun?: Map<string, FxUsagePayload>;
  providerByRun?: Map<string, string>;
  titleByRun?: Map<string, string>;
}) {
  return (
    <div
      role="tabpanel"
      id="task-panel-tabpanel-runs"
      aria-labelledby="task-panel-tab-runs"
      data-testid="runs-pane"
      className="min-h-0 flex-1 overflow-y-auto"
    >
      {runs.length === 0 ? (
        <div className="px-4 py-3 text-xs text-muted-foreground">
          {runsLoaded ? "No runs yet for this task." : "Loading runs…"}
        </div>
      ) : (
        <ul aria-label="Run history" className="divide-y divide-border/40">
          {runs.map((r, i) => (
            <li key={r.id} className="flex items-center justify-between gap-2 px-4 py-2 text-xs">
              <span className="flex min-w-0 items-center gap-2">
                <Badge variant={STATUS_VARIANT[r.status]} className="shrink-0">
                  {r.status}
                </Badge>
                <RunOriginBadges run={r} />
                <span className={cn("truncate", i > 0 && "text-muted-foreground")}>
                  Run #{runs.length - i} · {formatTime(r.startedAt)}
                </span>
              </span>
              <span className="flex shrink-0 items-center gap-1.5 font-mono text-[10px] text-muted-foreground">
                <span>
                  {formatDuration(r)}
                  {r.exitCode !== null && r.exitCode !== 0 && (
                    <span className="ml-1 text-destructive">exit {r.exitCode}</span>
                  )}
                </span>
                {usageByRun?.get(r.id) && <UsageChip usage={usageByRun.get(r.id)!} />}
                {providerByRun?.get(r.id) && <ProviderChip provider={providerByRun.get(r.id)!} />}
                {titleByRun?.get(r.id) && <SessionTitleChip title={titleByRun.get(r.id)!} />}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * Collapsible terminal section. Mounts {@link TerminalView} for the lifetime of
 * the panel so background tabs keep streaming even while collapsed; the PTYs
 * themselves live on the bun side and survive the panel closing entirely.
 * Defaults open when the task already has terminals (`openTerminalCount`).
 */
function TerminalsSection({ task, awaitReady, activeRepo, visible }: { task: Task; awaitReady: (forTaskId: string) => Promise<void>; activeRepo?: string | null; visible: boolean }) {
  // The Terminal tab. `TerminalView` (and its sockets) mounts the first time
  // the tab is shown and then stays mounted while the person looks at another
  // tab, so a running shell keeps streaming. `RunPanelBody` is NOT remounted
  // on a task switch, but this section is keyed on `task.id` at its call
  // site, so it (and the `TerminalView` it mounts) gets a fresh instance per
  // task, which closes the previous task's terminal sockets instead of
  // carrying them over.
  const [shown, setShown] = useState(visible);
  useEffect(() => {
    if (visible) setShown(true);
  }, [visible]);
  // Defer mounting `TerminalView` (and its `listTerminals` fetch) until the
  // stream-first gate opens — same non-essential-fetch deferral as the
  // git-status/PR-mergeability effects in `RunPanelBody` (see plan
  // §3.4(c)): without this, a terminal list request competes with the SSE
  // subscription for the webview's shared per-host connection budget in the
  // task-switch burst. Seeded false and re-resolved on every mount because
  // this component is keyed on `task.id` at its call site, so each task gets
  // its own fresh `ready` gate.
  const [ready, setReady] = useState(false);
  // `awaitReady` (RunPanelBody's `awaitStreamReady`) is a plain function
  // recreated every parent render, not a stable `useCallback` — captured in
  // a ref (same pattern as `onCloseRef` above) so this effect doesn't tear
  // down and re-run on every RunPanelBody re-render (e.g. the 2s kanban
  // poll). This component is keyed on `task.id` at its call site, so it
  // mounts fresh — and re-awaits — once per task regardless.
  const awaitReadyRef = useRef(awaitReady);
  awaitReadyRef.current = awaitReady;
  useEffect(() => {
    let cancelled = false;
    // Pass this section's own task id: the gate is task-keyed because this
    // mount effect runs BEFORE RunPanelBody's reset effect on a task switch,
    // so a bare "is the stream ready" boolean would still be the previous
    // task's answer here.
    const forTaskId = task.id;
    void awaitReadyRef.current(forTaskId).then(() => {
      if (!cancelled) setReady(true);
    });
    return () => { cancelled = true; };
  }, [task.id]);
  return (
    <div
      data-testid="terminals-section"
      role="tabpanel"
      id="task-panel-tabpanel-terminal"
      aria-labelledby="task-panel-tab-terminal"
      aria-hidden={visible ? undefined : true}
      // Hidden with `visibility`, never `display: none`: the pane keeps the
      // tab body's exact box (absolute over it), so xterm's fit() never sees a
      // zero size and never shrinks the shell (TerminalView.tsx).
      className={cn("min-h-0 flex-col", visible ? "flex flex-1" : "pointer-events-none invisible absolute inset-0 flex")}
    >
      <div className="min-h-0 flex-1">
        {ready && shown && (
          <TerminalView
            owner={{ kind: "task", id: task.id }}
            archived={task.archivedAt != null}
            // A multi task left with one repository keeps the selector.
            places={isMultiRepoTask(task) ? [{ value: null, label: "Workspace" }, ...(task.repositories ?? []).map((r) => ({ value: r.name, label: r.name }))] : undefined}
            activePlace={activeRepo ?? null}
          />
        )}
      </div>
    </div>
  );
}

/* ────────────────────────────────────────────────────────────────────────── *
 * Run log renderers — one component per RunEvent.stream kind.
 *
 * Codex (and any unstructured agent) sends raw stdout/stderr chunks; claude
 * sends typed events parsed out of its JSONL transcript. We dispatch on
 * `stream` and pick a renderer:
 *   stdout/stderr/status  — flat text (no styling for stdout, red for
 *                           stderr, divider for status)
 *   assistant             — markdown-ish text block
 *   thinking              — collapsed-by-default muted card
 *   tool_use              — call card with per-tool input formatter
 *   tool_result           — result card, paired to its tool_use by id
 *
 * Adjacent same-stream text events (stdout, assistant) are visually merged
 * by the surrounding spacing; we don't pre-coalesce in state because
 * dedup + replay invariants are easier when each event stays atomic.
 * ────────────────────────────────────────────────────────────────────────── */

type RunIndicatorMode = "off" | "active";

const RunEventList = memo(function RunEventList({
  events,
  stickyUserMessages,
  interactions = [],
  onInteractionResolved,
  runStatus,
  indicatorMode = "off",
  holdSummary = null,
  recoveryNotice = null,
  pausedRecovery = null,
  taskId,
  plans = [],
  onOpenPlan,
  onChatAbout,
  agentKind,
  claudeExt = false,
  ownCommands,
  knownServers,
  pathRoots,
}: {
  events: RunEvent[];
  /** True groups turns and pins each user message for its own response. */
  stickyUserMessages: boolean;
  interactions?: PendingInteraction[];
  onInteractionResolved?: (id: string) => void;
  runStatus?: Run["status"] | null;
  indicatorMode?: RunIndicatorMode;
  /** Non-null when the Main stream's turn has resolved but the task is still
   *  held in `running` by background work (a Monitor, a bg shell, a workflow,
   *  or a subagent) — rendered as a `HoldingIndicator` instead of the regular
   *  `RunningIndicator`, mutually exclusive with it. Computed by the caller
   *  (`holdSummary` in `RunPanelBody`) since it needs `task.column` and
   *  `runs`, neither of which this component has. */
  holdSummary?: string | null;
  /** fx's own live retry-progress line (`liveRecoveryNotice` in
   *  `RunPanelBody`, e.g. "⚠ Rate limited · HTTP 429 · … · retrying request
   *  in 8s · attempt 5/10"), rendered as a `RecoveryNotice` directly under
   *  `RunningIndicator`/`HoldingIndicator` at the bottom of the transcript —
   *  the same "what's happening right now, in place" slot the heartbeat
   *  occupies, not a transcript row, because it's ephemeral progress that
   *  keeps rewriting itself in place as fx retries. `null` whenever there's
   *  nothing live to show (see the caller's doc comment for the full gate).
   *  The persisted explanation of what actually happened (paused/recovered)
   *  lives in the transcript itself, written once by the driver — this prop
   *  is a separate, purely-derived, disappearing-on-its-own affordance. */
  recoveryNotice?: string | null;
  /** fx paused a response and the checkpoint is still resumable — rendered
   *  as a `PausedRecoveryNotice` + Resume button in the
   *  same bottom slot, mutually exclusive with `recoveryNotice` (see the
   *  caller's `pausedRecovery` doc comment for the full gate, including why
   *  it's archived- and subagent-tab-gated). `text` is the driver's own
   *  persisted paused summary line (`fxRecoverySummaryLine`) reused for the
   *  live affordance's label; `busy` disables the button while a resume request is
   *  in flight; `onResume` is the click handler. `null` when there's nothing
   *  to resume. */
  pausedRecovery?: ComponentProps<typeof PausedRecoveryNotice> | null;
  /** Threaded through to each `UserMessageBlock`'s `AttachmentChips` so a
   *  relative attachment ref can resolve against the task's worktree/workdir
   *  when the user clicks it. */
  taskId?: string;
  /** The task's own filesystem roots (`worktreePath`, `workdir`) — used by
   *  `UserMessageBlock` for DISPLAY-ONLY folding of expanded absolute `@`
   *  paths back to the mention form the user typed. Never consulted for
   *  chips/previews, which need the real absolute paths. Also consulted by
   *  `MdImage` (via `MdImageScopeContext`, provided below) to resolve a
   *  relative markdown image `src` against the task's roots. */
  pathRoots?: readonly (string | null | undefined)[];
  /** Plans detected on this task (`task.plans`) — Cursor's
   *  `createPlanToolCall` or claude-code's `ExitPlanMode`. Empty (`NO_PLANS`)
   *  for every other agent. Matched against each `tool_use` event's parsed id
   *  via `planByToolCallId` below to swap in a `PlanCard` for the matched
   *  event; also consulted directly by `TmuxPromptCard` (via
   *  `latestPlanMarkdown` below) to render the full plan markdown above
   *  claude's plan-approval buttons. */
  plans?: TaskPlan[];
  /** Opens the plan modal for the given plan id — wired to `RunPanelBody`'s
   *  `planDialogId` state exactly like `onInteractionResolved` is wired to
   *  `dismissInteraction`. */
  onOpenPlan?: (planId: string) => void;
  /** Quote a card in the message box; without it the cards don't offer it. */
  onChatAbout?: (card: string, quote: string) => void;
  /** This task's agent kind — gates `latestPlanMarkdown`'s fallback scan
   *  below to claude-code only (the only agent whose `TmuxPromptCard` ever
   *  needs it; cursor/codex/gemini tasks would otherwise pay the same
   *  per-tool_use JSON-parse cost for a value nothing consumes). */
  agentKind?: AgentKind;
  /** The task has the extensions manager (`claudeExtensionsOf`): an earlier `/mcp`-family message gets an "Open" action. */
  claudeExt?: boolean;
  /** The person's, the repository's and the plugins' own commands (`ownCommandNames`): one of these that was sent gets none. */
  ownCommands?: ReadonlySet<string>;
  /** Whether the task has a server or connector of a name (`shownServerNames`): a connector's name of several words decides. */
  knownServers?: (name: string) => boolean;
}) {
  // Index tool_results by their tool_use_id so the tool-use card can show
  // Normalise legacy `[tool: Name] {...}` / `[thinking] ...` / `[result] ...`
  // stdout strings (persisted before the structured-event refactor) into the
  // same shape live events use. Without this, replayed history from older
  // runs renders as ugly prefixed text while only the in-flight events get
  // proper cards.
  const normalised = useMemo(() => events.map(normalizeLegacyEvent), [events]);
  const managerCommands = useMemo(
    () => (claudeExt ? managerCommandLines(normalised, ownCommands, knownServers) : null),
    [claudeExt, normalised, ownCommands, knownServers],
  );

  // Formatted handoff usage (`docs/plans/formatted-handoff.md` D21): for an
  // assistant event holding a real `<handoff>` block, whether the runner
  // advanced on it ("used"), passed it over ("not-used"), or hasn't decided
  // yet (`null`). `handoffUsage` depends on the event only through its run
  // and whether it holds that run's LAST real block, so it reduces to two
  // values per run — computed here, then folded into a primitive signature
  // so the `blocks` memo below (and every memoized `AssistantBlock`) only
  // re-derives when a usage actually changes, not on every run poll or
  // pipeline refetch that hands the context fresh objects. A run with no
  // real block in view gets no entry (its events render no card, so usage
  // is moot). Empty, and free, whenever the handoff view is disabled: a
  // non-step task, a subagent tab, a delta-streaming harness.
  const handoffView = useHandoffView();
  const lastHandoffEventByRun = useMemo(
    () => (handoffView.enabled ? indexLastHandoffEventByRun(normalised) : null),
    [handoffView.enabled, normalised],
  );
  const handoffUsageKey = useMemo(() => {
    if (lastHandoffEventByRun === null) return "";
    const parts: string[] = [];
    for (const [runId, lastIndex] of lastHandoffEventByRun) {
      const base = {
        record: handoffView.record,
        eventRunId: runId,
        runSettled: handoffView.settledRunIds.has(runId),
      };
      const last = handoffUsage({ ...base, isLastBlockOfRun: true });
      const other = handoffUsage({ ...base, isLastBlockOfRun: false });
      if (last === null && other === null) continue;
      // Run ids are UUIDs — never contain the `|`/`\t` separators.
      parts.push(`${runId}|${lastIndex}|${last ?? ""}|${other ?? ""}`);
    }
    return parts.join("\t");
  }, [lastHandoffEventByRun, handoffView.record, handoffView.settledRunIds]);
  const handoffUsageByRun = useMemo(() => {
    type Usage = "used" | "not-used" | null;
    const out = new Map<string, { lastIndex: number; last: Usage; other: Usage }>();
    if (handoffUsageKey === "") return out;
    for (const entry of handoffUsageKey.split("\t")) {
      const [runId, lastIndex, last, other] = entry.split("|");
      out.set(runId!, {
        lastIndex: Number(lastIndex),
        last: (last || null) as Usage,
        other: (other || null) as Usage,
      });
    }
    return out;
  }, [handoffUsageKey]);

  // Full markdown for the plan `TmuxPromptCard`'s plan branch is about to
  // act on — the source of truth is the task's latest PENDING claude plan
  // (mirrors what `resolveClaudePlan` server-side is about to resolve),
  // falling back to scanning `normalised` for the latest `ExitPlanMode`
  // tool_use when no matching plan record has landed yet (a brief race: the
  // card can arrive before the orchestrator's chunk handler
  // has processed the `tool_use` chunk that creates the plan row).
  const latestPlanMarkdown = useMemo(() => {
    for (let i = plans.length - 1; i >= 0; i--) {
      const p = plans[i]!;
      if (p.status === "pending") return p.editedContent ?? p.content;
    }
    // The fallback below JSON-`safeParse`s every `tool_use` event in the
    // display window (up to `EVENTS_WINDOW_MAX`, ~3000) — only worth paying
    // for when the result could actually be consumed: claude-code is the
    // only agent kind with an `ExitPlanMode` signature, and the value is
    // only ever read by a claude plan-approval `TmuxPromptCard`, so skip
    // the scan entirely unless one is actually pending right now.
    if (agentKind !== "claude-code") return null;
    const hasPendingPlanPrompt = interactions.some(
      (i) => i.kind === "tmux_prompt" && CLAUDE_PLAN_PROMPT_RE.test(i.paneText),
    );
    if (!hasPendingPlanPrompt) return null;
    for (let i = normalised.length - 1; i >= 0; i--) {
      const e = normalised[i]!;
      if (e.stream !== "tool_use") continue;
      const parsed = safeParse<ParsedToolUse>(e.data);
      if (parsed?.name === "ExitPlanMode" && isRecord(parsed.input) && typeof parsed.input.plan === "string") {
        return parsed.input.plan;
      }
    }
    return null;
  }, [plans, normalised, agentKind, interactions]);

  // Finding 4 (per-card plan markdown): in a multi-plan session, several
  // `tmux_prompt` interactions can be pending at once but at most one is
  // ever the live plan-approval modal — pick the most recent plan-signature
  // one by `createdAt` so a historical/non-plan prompt never inherits the
  // newest plan's markdown via the shared `latestPlanMarkdown` above.
  const latestPlanPromptId = useMemo(() => {
    let latest: PendingInteraction | null = null;
    for (const it of interactions) {
      if (it.kind !== "tmux_prompt" || !CLAUDE_PLAN_PROMPT_RE.test(it.paneText)) continue;
      if (!latest || it.createdAt > latest.createdAt) latest = it;
    }
    return latest?.id ?? null;
  }, [interactions]);

  // Index tool_results by their tool_use_id so the tool-use card can show
  // the result inline beneath it. Falls back to a standalone tool-result
  // card when no matching tool_use was seen (legacy `[result]` strings have
  // no id and always render orphan).
  const resultByToolId = useMemo(() => {
    const map = new Map<string, ParsedToolResult>();
    for (const e of normalised) {
      if (e.stream !== "tool_result") continue;
      const parsed = cachedParseToolResult(e);
      if (parsed?.toolUseId) map.set(parsed.toolUseId, parsed);
    }
    return map;
  }, [normalised]);

  // Index plans by their raw (possibly-`\n`-containing) toolCallId so the
  // `tool_use` case below can do an O(1) lookup instead of a per-render scan
  // over `plans` — same perf rationale as `resultByToolId` above; this map
  // is one of the `blocks` memo's deps, not recomputed inside its loop.
  //
  // Keyed on a content signature (`plansKey`), not `plans` itself: the
  // `plans` state mirror in `RunPanelBody` gets a fresh array identity on
  // every genuine task-object change (each 2s poll), even when no plan on
  // this task actually changed. `PlanCard` (the only consumer of this map)
  // only renders `id`/`name`/`toolCallId`/`status` — `toolCallId` never
  // changes for a given plan record and `name` is fixed at creation, so
  // `id:status` is the only content that can invalidate what gets rendered.
  // Without this, `blocks` (a dep-of-`planByToolCallId` memo) recomputed
  // — and re-parsed every markdown block in a long conversation — on every
  // poll tick regardless of whether a plan changed.
  const plansKey = plans.map((p) => `${p.id}:${p.status}`).join("|");
  const planByToolCallId = useMemo(() => {
    const map = new Map<string, TaskPlan>();
    for (const p of plans) map.set(p.toolCallId, p);
    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentionally keyed on `plansKey` (id+status), not `plans` — see comment above.
  }, [plansKey]);

  // Interleave events and interaction cards by timestamp. Interactions
  // already carry a `createdAt`; pair each with the first event-index
  // whose ts is >= createdAt so it lands next to the agent activity that
  // prompted it. Anything still unmatched after the last event spills
  // out below as "since the run finished" — usually means a question
  // fired right at end_turn.
  const sortedInteractions = useMemo(
    () => [...interactions].sort((a, b) => a.createdAt - b.createdAt),
    [interactions],
  );
  const interactionByIndex = useMemo(() => {
    const slots = new Map<number, PendingInteraction[]>();
    let idx = 0;
    for (const it of sortedInteractions) {
      while (idx < normalised.length && (normalised[idx]?.ts ?? 0) <= it.createdAt) idx++;
      const bucket = slots.get(idx) ?? [];
      bucket.push(it);
      slots.set(idx, bucket);
    }
    return slots;
  }, [normalised, sortedInteractions]);

  /** Section key of each row in the last render (`groupStickySections`). */
  const sectionKeysRef = useRef<ReadonlyMap<string, string>>(new Map());

  // Render either turn-grouped sections with a sticky user-message header or
  // one flat, normally scrolling block list. Settings defaults to the former
  // because keeping the last sent message visible is useful while
  // multitasking; users who prefer a standard chat list select the latter.
  //
  // Memoized over the parsed inputs: this rebuilds the rendered element tree
  // only when the events / interactions / tool-result map actually change.
  // A bare `setRuns` poll re-render (every 2s) hits the cache, so React gets
  // the identical element references and bails out of the whole subtree —
  // without this, the O(n) loop + every block's markdown re-parsed on each
  // poll is what made long conversations lag. `renderEvent`/`renderInteraction`
  // live inside so their captured deps (`resultByToolId`, `onInteractionResolved`,
  // `planByToolCallId`, `onOpenPlan`) are tracked explicitly.
  const blocks = useMemo(() => {
    // A revised Cursor tool_use (same id, grown rawInput) replaces the
    // partial. Both rows can be in the live list; history keeps one.
    const supersededToolUses = supersededToolUseIndexes(normalised);
    // A Cursor ask block stays open only while its card is still pending.
    // The card also picks the waiting line. A missing card is not a live wait.
    const cursorAskByToolId = new Map<string, { delivery?: "live" | "restart-followup"; followupCause?: "restart" | "child-exit" }>();
    for (const bucket of interactionByIndex.values()) {
      for (const item of bucket) {
        if (item.kind === "ask_questions" && item.source === "cursor" && item.toolCallId) {
          cursorAskByToolId.set(item.toolCallId, { delivery: item.delivery, followupCause: item.followupCause });
        }
      }
    }
    // Wrap a rendered block in the `data-evid` carrier the search bar scrolls
    // to and imperatively highlights (`logRef.current?.querySelector('[data-
    // evid="…"]')` in RunPanelBody — see the highlight effect there). `evid`
    // is `i` from the loop below — the position of this event within
    // `normalised` (and so within `events`/`displayedEvents`), which is
    // exactly the id scheme `event-search.ts` uses. The wrapper carries the
    // key so the memoized block components underneath keep their
    // identity/props untouched. Only STATIC classes belong here — the
    // highlight ring itself is toggled by the DOM effect in RunPanelBody, not
    // by a render-time class, so this memo doesn't need `activeMatchId` as a
    // dep (re-deriving the whole block tree on every match navigation was
    // the point being fixed). `extraClassName` is used only by sticky mode:
    // the wrapper, as the direct flex child, is the element that must pin.
    // Returns `null` (no wrapper at all) when `node` is nullish, so an event
    // with nothing to render (e.g. an unparseable orphan tool_result — see
    // the `tool_result` case below) doesn't still leave a phantom empty div
    // consuming a `gap-4` slot in the section's flex column.
    const wrap = (
      key: string,
      evid: number,
      node: React.ReactNode,
      extraClassName?: string,
    ): React.ReactNode => {
      if (node === null || node === undefined) return null;
      return (
        <div key={key} data-evid={evid} className={extraClassName}>
          {node}
        </div>
      );
    };
    const renderEvent = (e: RunEvent, key: string, evid: number): React.ReactNode[] => {
      switch (e.stream) {
        case "user": {
          // A harness-stack continuation prompt is Agetor's own hidden send,
          // not the user's words. Normalize first: claude's JSONL twin of the
          // pasted prompt is `<pasted_content>`-wrapped, so only an exact raw
          // check would leak the hidden prompt as a visible bubble.
          const said = normalizeDeliveredUserText(e.data);
          if (isHarnessStackContinuation(said)) return [];
          const news = projectNewsBody(said);
          if (news !== null) return [wrap(key, evid, <ProjectNewsBlock body={news} />)];
          return [
            wrap(
              key,
              evid,
              <UserMessageBlock text={e.data} taskId={taskId} pathRoots={pathRoots} managerCommand={managerCommands?.get(evid)} />,
              stickyUserMessages ? "sticky top-0 z-10" : undefined,
            ),
          ];
        }
        case "assistant": {
          // A primitive (`"used" | "not-used" | null`), so `AssistantBlock`'s
          // `memo` holds across renders.
          const runUsage = handoffUsageByRun.get(e.runId);
          const usage = runUsage ? (evid === runUsage.lastIndex ? runUsage.last : runUsage.other) : null;
          const asked = parseToolBlock(e.data);
          if (!asked) return [wrap(key, evid, <AssistantBlock text={e.data} usage={usage} />)];
          return [
            wrap(
              key,
              evid,
              <>
                {asked.before && <AssistantBlock text={asked.before} usage={usage} />}
                <ToolRequestBlock calls={asked.calls} body={e.data.slice(asked.before.length)} />
              </>,
            ),
          ];
        }
        case "thinking":
          return [wrap(key, evid, <ThinkingBlock text={e.data} />)];
        case "compaction_summary":
          return [wrap(key, evid, <CompactionSummaryBlock text={e.data} />)];
        case "tool_use": {
          if (supersededToolUses.has(evid)) return [];
          const parsed = cachedParseToolUse(e);
          if (!parsed) return [wrap(key, evid, <RawText text={e.data} muted />)];
          // A detected Cursor plan replaces the generic tool-call card
          // entirely — this is the "finished after planning" moment the
          // user needs to act on, so it gets the same prominence
          // AskUserQuestion/ExitPlanMode get in `ToolUseBlock`, but as its
          // own dedicated card + modal rather than an expand-to-read block.
          const plan = planByToolCallId.get(parsed.id);
          if (plan) {
            return [wrap(key, evid, <PlanCard plan={plan} onOpenPlan={onOpenPlan} />)];
          }
          const result = resultByToolId.get(parsed.id);
          if (parseSentFilesToolUse(parsed.name, parsed.input)) {
            return [wrap(key, evid, <SentFilesCard call={parsed} result={result} taskId={taskId} />)];
          }
          const cursorWait = parsed.name === "askQuestionToolCall" ? cursorAskByToolId.get(parsed.id) : undefined;
          return [wrap(key, evid, <ToolUseBlock call={parsed} result={result} cursorWait={cursorWait} />)];
        }
        case "tool_result": {
          const parsed = cachedParseToolResult(e);
          // Unparseable JSON — `ToolResultBlock` would render nothing for it
          // anyway (its `!result` guard), so skip the wrapper entirely rather
          // than emitting an empty `data-evid` div.
          if (!parsed) return [];
          if (parsed.toolUseId && resultByToolId.get(parsed.toolUseId)) return [];
          return [wrap(key, evid, <ToolResultBlock result={parsed} />)];
        }
        case "status":
          // Suppress claude's synthetic "[Image: source: <path>]" breadcrumb
          // — it's a separate (isMeta) transcript entry for the attachment
          // itself, not a status worth showing, and the image is now
          // rendered as a proper thumbnail chip under the user bubble
          // instead. Uses the lax matcher (not the strict `imageSourceMetaPath`)
          // so historical rows persisted before this event type existed —
          // truncated at the old 140-char status cap, possibly missing the
          // trailing `]` or ending in an ellipsis — are filtered too, on
          // replay as well as live.
          if (isImageSourceMetaBreadcrumb(e.data)) return [];
          // Suppress UI-internal status sentinels — `PERMISSION_MODE_STATUS_
          // PREFIX` (used to feed a chip pinned below the transcript; that
          // chip is gone, but the suppression is NOT dead code — claude
          // emits one of these at every turn start and every mid-turn
          // Shift+Tab, so dropping this guard would spam a divider into the
          // scrollback for each one), `FX_USAGE_STATUS_PREFIX` (feeds the
          // run-row usage chip — `RunsList`'s `UsageChip`, derived in the
          // parent from the raw `events` state — not the transcript; fx's
          // `usage_update` cadence is unspecified ("MAY"), so leaving this
          // unsuppressed would spam a divider into the scrollback on every
          // update), `FX_PROVIDER_STATUS_PREFIX` (same story, one per turn —
          // feeds `RunsList`'s `ProviderChip` via `providerByRunId`), and
          // `FX_SESSION_TITLE_STATUS_PREFIX` (same story again — feeds
          // `RunsList`'s `SessionTitleChip` via `titleByRunId`, one per turn
          // at most since the driver already dedupes repeats and the
          // "Untitled session" placeholder). Single shared predicate so a
          // new sentinel can't leak into one surface while another
          // suppresses it.
          if (e.data.startsWith(HARNESS_SWAP_STATUS_PREFIX)) {
            const notice = parseHarnessSwapNotice(e.data);
            if (!notice) return [];
            return [
              wrap(
                key,
                evid,
                <StatusDivider
                  testId="harness-swap-divider"
                  text={`${formatHarnessSwapNotice(notice)} (${notice.position}/${notice.count})`}
                />,
              ),
            ];
          }
          if (e.data.startsWith(CREW_TASK_STATUS_PREFIX)) {
            const notice = parseCrewTaskNotice(e.data);
            return notice ? [wrap(key, evid, <ChatTaskCard notice={notice} />)] : [];
          }
          const git = parseGitNotice(e.data);
          if (git) return [wrap(key, evid, <GitNoticeLine notice={git} />)];
          const shots = parseBrowserShots(e.data);
          if (shots) return [wrap(key, evid, <BrowserShotsCard notice={shots} />)];
          if (isInternalStatusSentinel(e.data)) return [];
          return [wrap(key, evid, <StatusDivider text={e.data} plain={isCrewStatus(e.data)} />)];
        case "stderr":
          return [wrap(key, evid, <ErrorBlock text={e.data} />)];
        case "stdout":
        case "interaction":
        default:
          if (e.stream === "interaction") return [];
          return [wrap(key, evid, <RawText text={e.data} />)];
      }
    };
    // `data-interaction-id` is what the "Waiting for you" bar's Jump scrolls to.
    const renderInteraction = (it: PendingInteraction) => (
      <div key={`int-${it.id}`} data-interaction-id={it.id}>
        <InteractionCard
          req={it}
          onResolved={onInteractionResolved ?? (() => {})}
          planMarkdown={it.id === latestPlanPromptId ? latestPlanMarkdown : null}
          onChat={onChatAbout && ((quote) => onChatAbout(it.id, quote))}
        />
      </div>
    );

    if (stickyUserMessages) {
      // Grouping rules (incl. skipping a hidden continuation prompt, which
      // renders nothing and must not open a headerless section) live in
      // `groupStickySections`.
      const items: StickyItem<React.ReactNode>[] = [];
      const cardsItem = (cards: PendingInteraction[]): StickyItem<React.ReactNode> =>
        ({ kind: "cards", ids: cards.map((c) => c.id), nodes: cards.map(renderInteraction) });
      for (let i = 0; i < normalised.length; i++) {
        const e = normalised[i]!;
        const key = stableEventKey(e);
        const open = interactionByIndex.get(i);
        if (open) items.push(cardsItem(open));
        // News heads no section: what the user asked last stays in view.
        if (e.stream === "user" && projectNewsBody(normalizeDeliveredUserText(e.data)) === null) {
          items.push({ kind: "turn", key, header: renderEvent(e, key, i)[0] ?? null });
        } else {
          items.push({ kind: "body", key, nodes: renderEvent(e, key, i) });
        }
      }
      // Interactions that fired after the last event.
      const last = interactionByIndex.get(normalised.length);
      if (last) items.push(cardsItem(last));
      const sections = groupStickySections(items, sectionKeysRef.current);
      sectionKeysRef.current = stickySectionKeys(items, sections);
      return sections.map((section, index) => (
        <section key={section.key || `section-${index}`} className="flex flex-col gap-4">
          {section.header}
          {section.body}
        </section>
      ));
    }

    const out: React.ReactNode[] = [];
    for (let i = 0; i < normalised.length; i++) {
      const e = normalised[i]!;
      const key = stableEventKey(e);
      out.push(...(interactionByIndex.get(i) ?? []).map(renderInteraction), ...renderEvent(e, key, i));
    }
    // Interactions that fired after the last event ("since the run
    // finished") spill out at the bottom.
    out.push(...(interactionByIndex.get(normalised.length) ?? []).map(renderInteraction));
    return out;
  }, [normalised, interactionByIndex, resultByToolId, onInteractionResolved, onChatAbout, taskId, pathRoots, planByToolCallId, onOpenPlan, latestPlanMarkdown, latestPlanPromptId, stickyUserMessages, handoffUsageByRun, managerCommands]);

  // Scopes every `MdImage` under this list (assistant/user bubbles, tagged
  // segments, the plan-approval preview) to this task's id + roots without
  // threading props through each intermediate component. See
  // `MdImageScopeContext`'s doc comment in `MdImage.tsx`. `allowLocal: true`
  // — this is the user's own agent transcript, a trusted source, unlike
  // `GitHubDialog`'s scope-less (`allowLocal: false`) default.
  const mdImageScope = useMemo<MdImageScope>(
    () => ({ taskId, roots: pathRoots ?? EMPTY_MD_IMAGE_SCOPE.roots, allowLocal: true }),
    [taskId, pathRoots],
  );

  return (
    <MdImageScopeContext.Provider value={mdImageScope}>
      <div className="flex flex-col gap-4">
        {blocks}
        {indicatorMode !== "off" && runStatus === "running" && <RunningIndicator />}
        {holdSummary && <HoldingIndicator text={holdSummary} />}
        {recoveryNotice && <RecoveryNotice text={recoveryNotice} />}
        {pausedRecovery && <PausedRecoveryNotice {...pausedRecovery} />}
      </div>
    </MdImageScopeContext.Provider>
  );
});

/**
 * Pinned-at-bottom heartbeat shown while the agent is mid-turn. Hidden
 * when an interaction card is up — the card is the right affordance for
 * "waiting on you" and the spinner would compete with it. Follow-ups sent
 * while the agent is working fold into the active run, so there's no separate
 * "queued" state to surface — it's simply working or not.
 */
function RunningIndicator() {
  return (
    <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
      <span className="relative inline-flex size-2">
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-success/60 opacity-75" />
        <span className="relative inline-flex size-2 rounded-full bg-success" />
      </span>
      <span>Agent is working…</span>
    </div>
  );
}

/**
 * Pinned-at-bottom explainer for the "held in running" state: the turn itself
 * has resolved but the card stays in `running` because background work (a
 * Monitor, a bg shell, a workflow, or a subagent) hasn't settled yet — see
 * `holdSummary` above for the gating. Deliberately mutually exclusive with
 * `RunningIndicator` (only one of the two is ever rendered) and visually
 * quieter — a steady dot rather than `RunningIndicator`'s pulsing one, since
 * nothing is happening on the Main stream right now; the activity is
 * elsewhere, in the background tabs this line points at.
 */
function HoldingIndicator({ text }: { text: string }) {
  return (
    <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
      <span className="inline-flex size-2 shrink-0 rounded-full bg-info" />
      <span>{text}</span>
    </div>
  );
}

/**
 * Pinned-at-bottom, in-place progress line for an fx model call that's
 * mid-retry (`liveRecoveryNotice` in `RunPanelBody`, derived from the newest
 * `fx-recovery:` sentinel on the currently-`running` run). Lives right below
 * `RunningIndicator` — same reasoning as `HoldingIndicator`: this is "what's
 * happening under the transcript right now", not conversation content, so it
 * doesn't get a transcript row. It rewrites itself in place as new sentinels
 * arrive (the caller's memo recomputes on `events`) rather than accumulating
 * one row per retry attempt. The persisted "recovery paused …" / "✓
 * recovered …" lines that explain the outcome AFTER the fact live in the
 * transcript itself — written once by the driver at the terminal transition,
 * never derived here — so this component only ever shows the transient
 * in-progress state, never the aftermath. `title` carries the identical text
 * (there's no separate "long form" to fall back to); the visible line itself
 * is clamped to one row via `truncate` so a long fx message (which can run to
 * a full sentence with an embedded Gateway URL) doesn't wrap and push the
 * composer down — hovering it reveals the full line. The visible content
 * goes through `renderLinkified` so an embedded `https://…` Gateway URL
 * renders as a clickable link; `title` stays the plain `text` string (a
 * link inside a native tooltip wouldn't be clickable anyway).
 */
function RecoveryNotice({ text }: { text: string }) {
  return (
    <div
      data-testid="fx-recovery-notice"
      title={text}
      className="truncate rounded-md border border-warning/30 bg-warning/10 px-2 py-1 text-[11px] text-warning"
    >
      {renderLinkified(text)}
    </div>
  );
}

/**
 * Pinned-at-bottom notice for a PAUSED fx recovery checkpoint (when fx
 * pauses a response it keeps the turn resumable until something continues
 * it) plus the Resume affordance — same bottom slot as
 * `RecoveryNotice`, mutually exclusive with it (`pausedRecovery` in
 * `RunPanelBody` only ever computes non-null once the run has settled
 * `failed`, at which point no run is `running` any more so `recoveryNotice`
 * is already `null`). Unlike `RecoveryNotice` this one is NOT purely
 * ephemeral progress — it stays up until the user either resumes or sends a
 * new message (which the driver's own `cleared` sentinel will reflect,
 * collapsing this notice on the next render) — but it's still layered on top
 * of, not a replacement for, the driver's own persisted paused summary
 * line (`fxRecoverySummaryLine`) reused here as `text` — rendered through
 * `renderLinkified` so an embedded Gateway URL is clickable, same as
 * `RecoveryNotice`. Clicking Resume calls `RunPanelBody`'s
 * `handleResumeFxRecovery`, which posts to `POST /tasks/:id/fx-resume` and
 * continues the SAME paused model turn — no new user-authored message is
 * sent.
 *
 * `autoResume`/`stopped`/`onCancelAuto`/`cancelBusy` are the
 * `Task.fxRecovery`-derived auto-resume state layered on top of that same
 * checkpoint (`docs/plans/fx-recovery-follow-ups.md` §3.5): when
 * `autoResume` is set, a second line renders the live `useCountdown`
 * countdown plus a Cancel button that calls `RunPanelBody`'s
 * `handleCancelFxAutoResume` (`DELETE /tasks/:id/fx-auto-resume`); when
 * instead `stopped` is set (no timer currently pending, and a reason is on
 * record for why), a plain reason line explains it. Neither prop is
 * required — a caller with no auto-resume schedule at all (e.g. before T2's
 * engine has run) renders just the base notice + Resume button, identical
 * to before this field existed.
 */
function PausedRecoveryNotice({
  text,
  busy,
  onResume,
  unsupportedHint,
  autoResume,
  stopped,
  onCancelAuto,
  cancelBusy,
}: {
  text: string;
  busy: boolean;
  /** Absent when the installed fx can't resume; `unsupportedHint` shows instead. */
  onResume?: () => void;
  unsupportedHint?: string;
  autoResume?: TaskFxRecovery["autoResume"];
  stopped?: TaskFxRecovery["autoResumeStopped"];
  onCancelAuto?: () => void;
  cancelBusy?: boolean;
}) {
  const countdown = useCountdown(autoResume?.at ?? null);
  return (
    <div
      data-testid="fx-recovery-paused"
      className="flex flex-col gap-1.5 rounded-md border border-danger/30 bg-danger/10 px-2 py-1.5 text-[11px] text-danger"
    >
      <div className="flex items-start gap-2">
        <span className="min-w-0 flex-1">{renderLinkified(text)}</span>
        {onResume && (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-testid="fx-recovery-resume"
            disabled={busy}
            onClick={onResume}
            className="h-6 shrink-0 px-2 text-[11px]"
          >
            Resume
          </Button>
        )}
      </div>
      {unsupportedHint && (
        <span data-testid="fx-recovery-unsupported" className="text-danger/80">
          {unsupportedHint}
        </span>
      )}
      {autoResume && (
        <div className="flex items-center gap-2">
          <span data-testid="fx-recovery-countdown" className="min-w-0 flex-1">
            {`Auto-resume in ${countdown} (${autoResume.attempt}/${autoResume.max})`}
          </span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="fx-recovery-cancel-auto"
            disabled={cancelBusy}
            onClick={onCancelAuto}
            className="h-6 shrink-0 px-2 text-[11px] text-danger hover:text-danger"
          >
            Cancel
          </Button>
        </div>
      )}
      {stopped && (
        <span className="text-danger/80">
          {stopped === "exhausted"
            ? `Auto-resume gave up after ${FX_AUTO_RESUME_MAX} attempts.`
            : stopped === "cancelled"
              ? "Auto-resume cancelled."
              : stopped === "failed"
                ? "Auto-resume could not start — resume manually."
                : "Auto-resume disabled in Settings."}
        </span>
      )}
    </div>
  );
}

/**
 * Map an old `stdout` event with one of the pre-refactor prefixes
 * (`[tool: Name] {...}`, `[thinking] ...`, `[result] ...`) into the
 * structured shape live events now use. Anything that doesn't match is
 * returned unchanged. Pure; safe to memoise.
 *
 * The legacy mapper truncated tool input to 500 chars with a `…`
 * ellipsis, so JSON.parse on those rows fails. We try `repairTruncatedJson`
 * to recover whatever's parseable — at least the early fields like
 * AskUserQuestion's first question + leading options come back as a real
 * object so the per-tool renderer can show *something* useful.
 */
const normalizedEventCache = new WeakMap<RunEvent, RunEvent>();
let fallbackEventKeySeq = 0;
const fallbackEventKeys = new WeakMap<RunEvent, string>();

/**
 * Stable React reconciliation key for a transcript event. Never derives from
 * array index `i`, so front-trimming at `EVENTS_WINDOW_MAX` (3,000 events) or
 * prepending on "Load earlier" keeps every surviving row mounted instead of
 * remounting and re-parsing all 3,000 Markdown/tool subtrees on every flush.
 */
function stableEventKey(e: RunEvent): string {
  const se = e as RunEvent & { id?: number; dbId?: number };
  if (typeof se.dbId === "number") return `db-${se.dbId}`;
  if (typeof se.id === "number") return `ev-${se.id}`;
  let key = fallbackEventKeys.get(e);
  if (!key) {
    key = `obj-${++fallbackEventKeySeq}`;
    fallbackEventKeys.set(e, key);
  }
  return key;
}

function normalizeLegacyEvent(e: RunEvent): RunEvent {
  const cached = normalizedEventCache.get(e);
  if (cached) return cached;
  const result = normalizeLegacyEventUncached(e);
  normalizedEventCache.set(e, result);
  return result;
}

function normalizeLegacyEventUncached(e: RunEvent): RunEvent {
  // Old user-message events were emitted as `status` with a "you: " prefix.
  // Hoist them onto the dedicated "user" stream so they render as bubbles.
  if (e.stream === "status" && e.data.startsWith("you: ")) {
    return { ...e, stream: "user", data: e.data.slice("you: ".length) };
  }
  // Events tagged with a subagentId (background shells, Task subagents, …)
  // postdate the structured-event refactor entirely — subagent tagging didn't
  // exist when the legacy `[tool: X] `/`[thinking] `/`[result] ` stdout mapper
  // was retired, so no legacy row can carry one. Raw background-shell stdout
  // can legitimately *start* with one of those bracket prefixes (e.g. a test
  // run emitting `[result] 3 tests failed`), which would otherwise get
  // misparsed into a bogus structured tool-result card. Bail out before the
  // prefix matching below.
  if (e.subagentId) return e;
  if (e.stream !== "stdout" || !e.data) return e;
  const toolMatch = e.data.match(/^\[tool: ([^\]]+)\]\s*([\s\S]*)$/);
  if (toolMatch) {
    const rawInput = toolMatch[2] ?? "";
    let input: unknown;
    try {
      input = JSON.parse(rawInput);
    } catch {
      const repaired = repairTruncatedJson(rawInput);
      input = repaired ?? rawInput;
    }
    return {
      ...e,
      stream: "tool_use",
      data: JSON.stringify({ id: "", name: toolMatch[1], input }),
    };
  }
  const thinkingMatch = e.data.match(/^\[thinking\]\s*([\s\S]*)$/);
  if (thinkingMatch) {
    return { ...e, stream: "thinking", data: thinkingMatch[1]! };
  }
  const resultMatch = e.data.match(/^\[result\]\s*([\s\S]*)$/);
  if (resultMatch) {
    return {
      ...e,
      stream: "tool_result",
      data: JSON.stringify({ toolUseId: "", content: resultMatch[1] }),
    };
  }
  return e;
}

/**
 * Best-effort repair for legacy 500-char-truncated tool-input JSON. Walks
 * the string tracking quote and bracket/brace state, then closes whatever's
 * still open. Returns the parsed object on success, or null if the repair
 * doesn't yield valid JSON (some truncations are unrecoverable — e.g. cut
 * inside a number literal or a `\u` escape).
 *
 * The intent is "salvage the early fields the user can act on" — perfect
 * recovery is impossible since the tail bytes are gone.
 */
function repairTruncatedJson(input: string): unknown | null {
  let clean = input.replace(/…\s*$/u, "").replace(/\s+$/u, "");
  if (!clean) return null;
  let inString = false;
  let escape = false;
  const stack: string[] = [];
  for (const ch of clean) {
    if (escape) { escape = false; continue; }
    if (inString) {
      if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") stack.push("}");
    else if (ch === "[") stack.push("]");
    else if (ch === "}" || ch === "]") stack.pop();
  }
  // If we cut mid-escape (`\` is the last char before the cut), drop it —
  // otherwise the closer-injection will produce an invalid `\<closer>`.
  if (escape) clean = clean.slice(0, -1);
  let repaired = clean;
  if (inString) repaired += '"';
  // Trailing commas would invalidate the repair — strip before closing.
  repaired = repaired.replace(/,\s*$/u, "");
  while (stack.length) repaired += stack.pop()!;
  try { return JSON.parse(repaired); } catch { return null; }
}

// `title` is additive, fx-only (`src/bun/fx-acp.ts` carries fx's own
// `tool_call.title` alongside `name` when it differs) — every other agent
// kind's `tool_use` JSON simply lacks the key, and `ToolUseBlock` only
// renders it when present.
interface ParsedToolUse { id: string; name: string; input: unknown; serverSide?: boolean; title?: string }
interface ParsedToolResult {
  toolUseId: string;
  content: unknown;
  isError?: boolean;
  attachments?: ToolResultAttachment[];
  /** Present only on a row the archived-history retention pass trimmed — the
   *  FIRST key of the persisted payload (`src/shared/tool-result-trim.ts`).
   *  `content` is then the first 4 KB of the original; the muted
   *  `tool-result-trimmed` line under the fold header says so. */
  retention?: ToolResultRetention;
}

/**
 * Drop the tool events the transcript never shows (D19): every
 * `tool_use`/`tool_result` stamped `internal: true` (`isHiddenToolEvent`),
 * plus any `tool_result` answering a hidden `tool_use` even when the result
 * itself carries no stamp — otherwise it would render as an orphan result
 * card for a call the user never sees. Persisted rows are untouched; this is
 * display-only. Returns `events` itself when nothing is hidden, so the
 * common case allocates nothing.
 */
function dropHiddenToolEvents(events: RunEvent[]): RunEvent[] {
  let hiddenIds: Set<string> | null = null;
  let anyHidden = false;
  for (const e of events) {
    if (!isHiddenToolEvent(e.stream, e.data)) continue;
    anyHidden = true;
    if (e.stream === "tool_use") {
      const id = safeParse<{ id?: unknown }>(e.data)?.id;
      if (typeof id === "string" && id) (hiddenIds ??= new Set()).add(id);
    }
  }
  if (!anyHidden) return events;
  return events.filter((e) => {
    if (isHiddenToolEvent(e.stream, e.data)) return false;
    if (e.stream !== "tool_result" || !hiddenIds) return true;
    const toolUseId = safeParse<{ toolUseId?: unknown }>(e.data)?.toolUseId;
    return !(typeof toolUseId === "string" && hiddenIds.has(toolUseId));
  });
}

function safeParse<T>(s: string): T | null {
  try { return JSON.parse(s) as T; } catch { return null; }
}

// Per-event-object JSON parse caches: keep ParsedToolUse / ParsedToolResult
// object identities stable across streaming flushes so `React.memo` on
// ToolUseBlock / ToolResultBlock / SentFilesCard actually bails out.
const parsedToolUseCache = new WeakMap<RunEvent, ParsedToolUse | null>();
const parsedToolResultCache = new WeakMap<RunEvent, ParsedToolResult | null>();

function cachedParseToolUse(e: RunEvent): ParsedToolUse | null {
  if (parsedToolUseCache.has(e)) return parsedToolUseCache.get(e) ?? null;
  const parsed = safeParse<ParsedToolUse>(e.data);
  parsedToolUseCache.set(e, parsed);
  return parsed;
}

function cachedParseToolResult(e: RunEvent): ParsedToolResult | null {
  if (parsedToolResultCache.has(e)) return parsedToolResultCache.get(e) ?? null;
  const parsed = safeParse<ParsedToolResult>(e.data);
  parsedToolResultCache.set(e, parsed);
  return parsed;
}

function findScrollParent(el: HTMLElement | null): HTMLElement | null {
  let cur: HTMLElement | null = el?.parentElement ?? null;
  while (cur) {
    const oy = getComputedStyle(cur).overflowY;
    if (oy === "auto" || oy === "scroll") return cur;
    cur = cur.parentElement;
  }
  return null;
}

// ReactMarkdown `components` maps (ASSISTANT_MD_COMPONENTS / USER_MD_COMPONENTS)
// live in ./md-components.tsx — hoisted there (not just to module scope here)
// so `PlanDialog` can share the exact same link/code-block treatment without
// importing back from this file (that used to be a circular import: PlanDialog
// -> RunPanel -> PlanDialog). See md-components.tsx's doc comment.

export const UserMessageBlock = memo(function UserMessageBlock({ text, taskId, pathRoots, managerCommand }: {
  text: string;
  taskId?: string;
  pathRoots?: readonly (string | null | undefined)[];
  /** The manager command this turn sent, or got answered (`managerCommandLines`): offers to open the manager with it. */
  managerCommand?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const [needsToggle, setNeedsToggle] = useState(false);
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const contentRef = useRef<HTMLDivElement>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  // Carries the pre-toggle measurements from the click handler into the
  // useLayoutEffect below — used to compensate the scroll container by the
  // bubble's height delta so content below the bubble stays at the same
  // visual position after expand/collapse.
  const pendingAdjustRef = useRef<{ scroller: HTMLElement; prevHeight: number } | null>(null);
  const handoffCards = useHandoffView().enabled;

  // Normalize once, up front, and feed every branch below from this single
  // string instead of the raw wire `text`: CR→LF (a paste-buffer
  // artifact of older events — see event-dedup.ts) then `normalizeDeliveredUserText`
  // (shared/user-message.ts) — which strips agetor's former typed lead-in
  // line (retired; only historical events carry it)
  // and unwraps claude CLI's `<pasted_content id="…">…</pasted_content
  // id="…">` wrapper around a bracketed-paste follow-up (see
  // docs/plans/pasted-content-tags.md D1/D2). Without this, a pasted send's
  // lead-in + wrapper tags would show up verbatim in the ordinary-message
  // fallback branch (`ordinary` below), which — unlike `parsed` — used to
  // read straight off `text`. `parseUserMessage` re-runs the same
  // normalization internally (a no-op here since it's already applied — see
  // `normalizeDeliveredUserText`'s identity-on-no-match contract), so
  // handing it already-normalized text changes nothing about its own
  // behavior; it just means every downstream consumer (segments, path
  // folding, "Show more" measuring, copy/quote of the bubble) sees the same
  // clean string.
  const normalizedText = useMemo(
    () => normalizeDeliveredUserText(text.replace(/\r\n?/g, "\n")),
    [text],
  );

  // Agetor's own automatic handoff-format reminder (see
  // HANDOFF_REMINDER_MARKER / composeHandoffReminder in shared/pipeline.ts)
  // is a `user` event Agetor sent, not the user's own words — a `user`
  // message whose first line is exactly the marker (any spelling in
  // HANDOFF_REMINDER_MARKERS — older persisted reminders keep rendering).
  // Display-only: strip
  // that marker line before parsing/rendering (the badge below substitutes
  // for it) and never touch the raw persisted event.
  const isHandoffReminder = useMemo(() => {
    const nl = normalizedText.indexOf("\n");
    const firstLine = nl === -1 ? normalizedText : normalizedText.slice(0, nl);
    return isHandoffReminderMarker(firstLine);
  }, [normalizedText]);
  const displayText = useMemo(() => {
    if (!isHandoffReminder) return normalizedText;
    const nl = normalizedText.indexOf("\n");
    const rest = nl === -1 ? "" : normalizedText.slice(nl + 1);
    return rest.replace(/^\n+/, "");
  }, [normalizedText, isHandoffReminder]);

  // Recognize slash-command invocations (XML expansion or plain echo),
  // `<local-command-stdout>` blocks, and (see `src/shared/user-message.ts`'s
  // "tagged" kind) any other message carrying balanced top-level tags — a
  // background skill launch, a shell escape, or a user's own prompt tags —
  // so all of these render as structured UI instead of literal `<tag>` text.
  // `null` for an ordinary message — the fallback branch below renders
  // exactly what this component always has. Fed `displayText` (the marker
  // line already stripped for a handoff reminder) rather than
  // `normalizedText` directly. A handoff reminder is forced to `null`
  // (skipping `parseUserMessage` entirely) rather than run through it: its
  // body legitimately contains an unbalanced `<handoff>`/`</handoff>` pair
  // (the reminder text names the tag, and the repeated contract mentions its
  // closing form) that would otherwise be mis-detected as a top-level tag
  // spanning most of the message — it should always render as plain
  // markdown, never segmented.
  const parsed = useMemo(
    () => (isHandoffReminder ? null : parseUserMessage(displayText)),
    [isHandoffReminder, displayText],
  );

  // For an ordinary (non-command) message, split off a trailing "Referenced
  // files/folders:" block the same way the command branch already does, so
  // an image-attached (or file/folder-attached) send renders its paths as
  // chips instead of a literal bullet list in the markdown body. When
  // there's no trailing refs block, `splitReferences` returns `args`
  // unchanged and an empty `references` array, so this is a no-op split for
  // the common case.
  const ordinary = useMemo(
    () => splitReferences(displayText),
    [displayText],
  );

  // Strip `[Image #N]` placeholders only when the message actually carries
  // references — a user who literally types "[Image #1]" in a plain message
  // with no attachments keeps their text verbatim. Computed for both the
  // command-args and ordinary-message branches below (used for the
  // truthiness check as well as the rendered body, so an args string that's
  // non-empty only because of a placeholder doesn't render an empty
  // markdown block).
  const commandArgsText =
    parsed?.kind === "command" && parsed.command.references.length > 0
      ? stripImagePlaceholders(parsed.command.args)
      : (parsed?.kind === "command" ? parsed.command.args : "");
  const ordinaryArgsText =
    ordinary.references.length > 0
      ? stripImagePlaceholders(ordinary.args)
      : ordinary.args;

  // Display-only: fold expanded absolute paths under the task's own roots
  // back to the `@rel` mention the user typed (send-time expansion produced
  // them — see docs/architecture/at-file-references.md). Applied to the rendered markdown/segment body
  // ONLY; the references arrays keep absolute paths for chips/previews.
  // Shortening runs BEFORE segmentation below: it never touches tag markup
  // (tags aren't paths) and it already skips code spans itself, so the
  // segment parser sees the folded text and both features compose. A step
  // prompt's untrusted-handoff spans are kept verbatim: a saved-handoff
  // placeholder carries an absolute file path that the handoff card looks
  // its record up by, and folding it to `@rel` would break that lookup.
  const foldPaths = useCallback(
    (s: string) =>
      pathRoots?.length ? mapTextOutsideHandoffSpans(s, (t) => shortenTaskPaths(t, pathRoots)) : s,
    [pathRoots],
  );
  const displayCommandArgs = useMemo(() => foldPaths(commandArgsText), [foldPaths, commandArgsText]);
  const displayOrdinaryArgs = useMemo(() => foldPaths(ordinaryArgsText), [foldPaths, ordinaryArgsText]);

  // A slash command's args are an intended user message too — segment them
  // the same general way a `tagged` message's text is segmented below, so a
  // command invoked with e.g. `<context>…</context>` in its args also gets
  // structured rendering instead of literal tag text. Unused (and cheap:
  // `commandArgsText` is `""`) when `parsed.kind !== "command"`.
  const commandSegments = useMemo(
    () => parseMessageSegments(displayCommandArgs),
    [displayCommandArgs],
  );

  // For the `tagged` kind: strip `[Image #N]` placeholders when the message
  // carries references (mirroring the command/ordinary branches above), fold
  // paths, then segment. Always re-segments from the display text — the
  // pre-parsed `parsed.segments` can't be reused once shortening may have
  // rewritten path strings inside them. Unused (and cheap) when
  // `parsed.kind !== "tagged"`.
  const taggedSegments = useMemo((): MessageSegment[] => {
    if (!parsed || parsed.kind !== "tagged") return [];
    const text = parsed.references.length > 0 ? stripImagePlaceholders(parsed.text) : parsed.text;
    return parseMessageSegments(foldPaths(text));
  }, [parsed, foldPaths]);

  // Default to the collapsed ~3-line cap and measure once mounted. The cap
  // is always rendered so short messages don't flash full-height first;
  // the toggle button only surfaces when scrollHeight exceeds clientHeight,
  // i.e. content actually overflows the cap. When a command has no args (no
  // `contentRef` div rendered at all), reset rather than early-return so a
  // stale toggle can't survive a text change that removed the capped div.
  useEffect(() => {
    const el = contentRef.current;
    if (!el) {
      setNeedsToggle(false);
      return;
    }
    setNeedsToggle(el.scrollHeight > el.clientHeight + 2);
    // A bubble that mounts while another panel tab shows sits in a
    // display:none pane and measures 0 x 0, so measure again once it gains
    // a size (the tab coming back). Skipped while expanded: the uncapped box
    // never overflows, and "Show less" must stay.
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (expandedRef.current) return;
      setNeedsToggle(el.scrollHeight > el.clientHeight + 2);
    });
    ro.observe(el);
    return () => ro.disconnect();
    // Keyed on the RENDERED strings, not `text`: the display-only path
    // shortening derives from `pathRoots` too, which changes when a task's
    // worktree materializes — measuring `text` alone left a stale
    // "Show more" on bubbles whose folded content no longer overflows.
    // `handoffCards` too: on a step's prompt bubble the formatted handoff
    // cards replace the inlined JSON, so the overflow must be re-measured
    // whenever that rendering switches on or off.
  }, [displayCommandArgs, displayOrdinaryArgs, taggedSegments, handoffCards]);

  // After expand/collapse commits, apply the saved scroll-top compensation.
  useLayoutEffect(() => {
    const pending = pendingAdjustRef.current;
    if (!pending || !bubbleRef.current) return;
    const delta = bubbleRef.current.offsetHeight - pending.prevHeight;
    if (delta !== 0) pending.scroller.scrollTop += delta;
    pendingAdjustRef.current = null;
  }, [expanded]);

  const onToggle = () => {
    const bubble = bubbleRef.current;
    if (bubble) {
      const scroller = findScrollParent(bubble);
      if (scroller) {
        pendingAdjustRef.current = { scroller, prevHeight: bubble.offsetHeight };
      }
    }
    setExpanded((v) => !v);
  };

  const collapseClassName = cn(
    "agetor-md",
    expanded ? "max-h-[40vh] overflow-y-auto" : "max-h-[4.8rem] overflow-hidden",
  );

  const openManager = managerCommand && taskId ? <OpenManagerButton taskId={taskId} command={managerCommand} /> : null;

  return (
    <div className="flex justify-end">
      <div ref={bubbleRef} className="max-w-[85%] rounded-2xl rounded-br-md border border-primary/30 bg-card px-3 py-1.5 text-foreground shadow-sm">
        {isHandoffReminder && <HandoffReminderBadge />}
        {parsed?.kind === "command-output" ? (
          <>
            <MachineLabel>command output</MachineLabel>
            <div ref={contentRef} className={collapseClassName}>
              <CommandOutputBody output={parsed.output} />
            </div>
            {openManager && <div className="mt-1">{openManager}</div>}
          </>
        ) : parsed?.kind === "command" ? (
          <>
            <div className="mb-0.5 text-[9px] font-semibold uppercase tracking-wide text-primary/80">
              you
            </div>
            <div className="mb-1 flex flex-wrap items-center gap-1.5">
              <span className="inline-flex items-center gap-1 rounded-md border border-primary/40 bg-primary/15 px-1.5 py-0.5 font-mono text-[11px] font-medium text-primary">
                <SquareSlash className="size-3" />
                {parsed.command.name}
              </span>
              {openManager}
            </div>
            {commandArgsText && (
              <div ref={contentRef} className={collapseClassName}>
                <MessageSegments segments={commandSegments} />
              </div>
            )}
            <AttachmentChips references={parsed.command.references} taskId={taskId} />
          </>
        ) : parsed?.kind === "tagged" ? (
          <>
            {hasAuthoredContent(taggedSegments) && <MachineLabel>you</MachineLabel>}
            <div ref={contentRef} className={collapseClassName}>
              <MessageSegments segments={taggedSegments} />
            </div>
            <AttachmentChips references={parsed.references} taskId={taskId} />
          </>
        ) : (
          <>
            <div className="mb-0.5 text-[9px] font-semibold uppercase tracking-wide text-primary/80">
              you
            </div>
            <div ref={contentRef} className={collapseClassName}>
              {/* The UN-shortened text plus `pathRoots`: on a step's prompt
                  bubble the untrusted-handoff spans are split out first (a
                  placeholder's handoff-file path must stay absolute for its
                  record lookup), then only the text parts are folded with
                  `shortenTaskPaths`. Otherwise it renders exactly the
                  `ReactMarkdown` of `displayOrdinaryArgs` it always did. */}
              <UserHandoffMarkdown text={ordinaryArgsText} pathRoots={pathRoots} />
            </div>
            <AttachmentChips references={ordinary.references} taskId={taskId} />
          </>
        )}
        {needsToggle && (
          <button
            type="button"
            onClick={onToggle}
            className="mt-1 text-[10px] font-medium uppercase tracking-wide text-primary/70 hover:text-primary"
          >
            {expanded ? "Show less" : "Show more"}
          </button>
        )}
      </div>
    </div>
  );
});

/**
 * One assistant message. Delegates to `AssistantHandoffMessage`, which
 * renders exactly the `agetor-md` markdown this block always did — unless
 * the handoff view is enabled (a pipeline step's Main stream on a
 * message-level harness) and the message carries a real `<handoff>` block,
 * which then renders as a card between the prose before and after it
 * (`docs/plans/formatted-handoff.md` D3, D15). `usage` is the block's D21
 * usage, computed by `RunEventList` as a primitive so this `memo` holds.
 */
const AssistantBlock = memo(function AssistantBlock({
  text,
  usage = null,
}: {
  text: string;
  usage?: "used" | "not-used" | null;
}) {
  return <AssistantHandoffMessage text={text} usage={usage} />;
});

const RawText = memo(function RawText({ text, muted }: { text: string; muted?: boolean }) {
  return (
    <div
      className={cn(
        "whitespace-pre-wrap font-mono text-[11px]",
        muted ? "text-muted-foreground" : "text-foreground",
      )}
    >
      {renderLinkified(text)}
    </div>
  );
});

const ErrorBlock = memo(function ErrorBlock({ text }: { text: string }) {
  return (
    <div className="whitespace-pre-wrap rounded-md border border-destructive/40 bg-destructive/5 p-2 font-mono text-[11px] text-destructive">
      {renderLinkified(text)}
    </div>
  );
});

/**
 * Harness-stack state in the task header: a pending swap, a recent move, a
 * live retry run, or an all-exhausted countdown with a manual "Run now". The
 * copy comes from `harnessStackBannerView` (lib/harness-stack-banner.ts).
 * Reset per task id so the countdown of a previously selected task never
 * paints on the next one.
 */
function HarnessStackBanner({
  task,
  stacks,
  harnesses,
  onRunTask,
  onOpenSettingsHarnesses,
  inChat = false,
}: {
  task: Task;
  stacks: HarnessStack[];
  harnesses: Harness[];
  onRunTask?: (task: Task) => void | Promise<void>;
  onOpenSettingsHarnesses?: () => void;
  /** Above a project's chat, where a line in the conversation tells of a move that is over. */
  inChat?: boolean;
}) {
  const target = task.harnessState?.allExhausted?.nextAttemptAt ?? null;
  // One shared ticking clock (also used by the fx countdown); reset per task
  // and per target so a previous task's time never paints on the next one.
  const now = useNowTicker(target != null && target > 0, `${task.id}:${target ?? ""}`);
  // In-flight guard for "Run now", tagged with the task id so a switch to
  // another task never inherits the previous task's disabled button.
  const [runningNowFor, setRunningNowFor] = useState<string | null>(null);
  const labelOf = (id: string) =>
    stacks.flatMap((s) => s.members).find((m) => m.harnessId === id)?.label
      ?? harnesses.find((h) => h.id === id)?.label
      ?? id;
  const view = harnessStackBannerView(task, labelOf, now, inChat);
  if (!view || (inChat && view.kind === "moved")) return null;
  if (view.kind === "pending") {
    return (
      <div className={cn("text-xs text-info", !inChat && "mt-1")} data-testid="harness-swap-pending">
        {view.text}
      </div>
    );
  }
  if (view.kind === "moved") {
    return (
      <div className="mt-1 text-xs text-muted-foreground" data-testid="harness-stack-moved">
        {view.text}
      </div>
    );
  }
  if (view.kind === "retry-running") {
    return (
      <div className={cn("text-xs text-info", !inChat && "mt-1")} data-testid="harness-stack-retry-running">
        {view.text}
      </div>
    );
  }
  const runBusy = runningNowFor === task.id;
  const runNow = () => {
    if (!onRunTask || runBusy) return;
    const id = task.id;
    setRunningNowFor(id);
    // App's start handler reports its own failures (toast); this only clears
    // the in-flight guard, so a rejection is swallowed here, not left unhandled.
    void Promise.resolve(onRunTask(task))
      .catch(() => {})
      .finally(() => {
        setRunningNowFor((cur) => (cur === id ? null : cur));
      });
  };
  return (
    <div className={cn("space-y-1 text-xs text-warning", !inChat && "mt-1")} data-testid="harness-stack-exhausted">
      <div className="flex flex-wrap items-center gap-2">
        <span>{view.text}</span>
        {onRunTask && view.runNow && (
          <Button
            size="sm"
            variant="outline"
            className="h-6 border-warning/40 px-2 text-[11px] text-warning hover:bg-warning/10"
            data-testid="harness-stack-run-now"
            title="Run now on a cooling account and reset the retry cap"
            disabled={runBusy}
            onClick={runNow}
          >
            <Play className="mr-1 size-3" /> {runBusy ? "Starting…" : "Run now"}
          </Button>
        )}
        {onOpenSettingsHarnesses && view.openHarnesses && (
          <Button
            size="sm"
            variant="outline"
            className="h-6 border-warning/40 px-2 text-[11px] text-warning hover:bg-warning/10"
            data-testid="harness-stack-open-harnesses"
            onClick={onOpenSettingsHarnesses}
          >
            Open Harnesses
          </Button>
        )}
      </div>
      {view.reasons.length > 0 && (
        <ul className="list-disc space-y-0.5 pl-4 text-[11px]" data-testid="harness-stack-member-reasons">
          {view.reasons.map((line, i) => (
            <li key={`${i}:${line}`}>{line}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * "Switch to next account" for a task in a stack of two or more accounts
 * (D12), next to the account line. The core decides whether the move happens
 * now (idle task) or when the live turn ends (`scheduled`); this only
 * reflects the answer. The in-flight and scheduled flags live in the core's
 * answer and `task.harnessState.scheduledSwitch`, so a reload or a CLI
 * request shows the same state; the busy flag is tagged with the task id so
 * switching tasks mid-request leaks nothing. An archived task offers no
 * switch (the core refuses it); a switch still scheduled on one keeps its
 * Cancel. Exported for its render test.
 *
 * `part` is one half of it: a project's header has room for an icon only, and
 * what is scheduled stands below it.
 */
export function SwitchAccountControl({
  task,
  stacks,
  harnesses,
  onTaskFieldsChanged,
  part,
}: {
  task: Task;
  stacks: HarnessStack[];
  harnesses: Harness[];
  onTaskFieldsChanged?: (taskId: string, partial: Partial<Task>) => void;
  part?: "button" | "scheduled";
}) {
  const [busy, setBusy] = useState<{ taskId: string; op: "switch" | "cancel" } | null>(null);
  const [said, setSaid] = useState<{ taskId: string; text: string } | null>(null);
  const scheduled = task.harnessState?.scheduledSwitch != null;
  const offerSwitch = task.archivedAt == null && stackPositionFor(stacks, task.agent) !== null;
  if (!offerSwitch && !scheduled) return null;
  if (part === "scheduled" && !scheduled) return null;
  const taskBusy = busy?.taskId === task.id ? busy.op : null;
  const mergeResult = (updated: Task) => {
    onTaskFieldsChanged?.(task.id, { agent: updated.agent, harnessState: updated.harnessState });
  };
  const run = async (op: "switch" | "cancel") => {
    if (busy?.taskId === task.id) return;
    const id = task.id;
    setBusy({ taskId: id, op });
    try {
      if (op === "cancel") {
        const res = await api.cancelScheduledAccountSwitch(id);
        mergeResult(res.task);
      } else {
        const res = await api.switchTaskAccount(id);
        mergeResult(res.task);
        if (res.status === "switched") {
          const text = `Switched to ${harnesses.find((h) => h.id === res.task.agent)?.label ?? res.task.agent}`;
          // Beside the harness list, that shows it.
          if (part === "button") setSaid({ taskId: id, text });
          else toast.success(text);
        }
      }
    } catch (e) {
      const failure = switchAccountFailureToast(e);
      toast.error(failure.title, { description: failure.description });
    } finally {
      setBusy((cur) => (cur?.taskId === id ? null : cur));
    }
  };
  if (part === "button") {
    // It stays, and keeps the focus, while what it asked for waits.
    const waits = scheduled ? "Switch scheduled for the end of this turn" : null;
    const label = waits ?? (taskBusy === "switch" ? "Switching…" : "Switch to next account");
    return (
      <>
        <Tooltip label={label} className="shrink-0">
          <Button size="icon" variant="ghost" className="size-7" aria-label={label} blocked={scheduled || taskBusy !== null} onClick={() => void run("switch")} data-testid="switch-account-button">
            <ArrowRightLeft className={cn("size-3.5", taskBusy !== null && "animate-pulse")} aria-hidden />
          </Button>
        </Tooltip>
        <span role="status" className="sr-only">{waits ?? (said?.taskId === task.id ? said.text : "")}</span>
      </>
    );
  }
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5" data-testid="switch-account-control">
      {scheduled ? (
        <>
          <span className="text-info" data-testid="switch-account-scheduled">
            Switch scheduled for the end of this turn
          </span>
          <Button
            size="sm"
            variant="outline"
            className="h-5 px-1.5 text-[10px]"
            data-testid="switch-account-cancel"
            disabled={taskBusy !== null}
            onClick={() => void run("cancel")}
          >
            {taskBusy === "cancel" ? "Cancelling…" : "Cancel"}
          </Button>
        </>
      ) : (
        <Button
          size="sm"
          variant="outline"
          className="h-5 px-1.5 text-[10px]"
          data-testid="switch-account-button"
          title="Move this task to the next account in its stack, keeping the conversation"
          disabled={taskBusy !== null}
          onClick={() => void run("switch")}
        >
          {taskBusy === "switch" ? "Switching…" : "Switch to next account"}
        </Button>
      )}
    </span>
  );
}

// `text` stays a plain `string` prop (not the `renderLinkified` output)
// specifically so `memo`'s default shallow comparator actually catches a
// same-text rerender: `renderLinkified` returns a freshly allocated array
// whenever it finds a link, so passing its result as the prop would hand
// this component a new-identity node on every parent render and defeat the
// memo outright. Linkifying happens INSIDE the component instead, via
// `useMemo` keyed on `text`, so a status line carrying a bare URL (e.g. an
// fx recovery/auto-resume line) still renders it as a clickable
// `ExternalLink`, and a no-URL line still renders the identical text node
// across rerenders.
/** `plain` keeps the letters as they are, for a line that quotes what somebody wrote. */
const StatusDivider = memo(function StatusDivider({ text, testId, plain = false }: { text: string; testId?: string; plain?: boolean }) {
  const content = useMemo(() => renderLinkified(text), [text]);
  return (
    <div data-testid={testId} className={cn("flex items-center gap-2 py-1 text-muted-foreground", plain ? "text-xs" : "text-[10px] uppercase tracking-wide")}>
      <span className="h-px min-w-4 flex-1 bg-border" />
      <span className={cn(plain && "min-w-0 break-words text-center")}>{content}</span>
      <span className="h-px min-w-4 flex-1 bg-border" />
    </div>
  );
});

/** Something an agent of the project did on a Git host. */
const GitNoticeLine = memo(function GitNoticeLine({ notice }: { notice: GitNotice }) {
  const text = gitNoticeText(notice);
  return (
    <div data-testid="git-notice" className="flex items-center gap-2 py-1 text-xs text-muted-foreground">
      <GitPullRequest className="size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 [overflow-wrap:anywhere]">{notice.url ? <ExternalLink href={notice.url}>{text}</ExternalLink> : text}</span>
    </div>
  );
});

/** Tooltip for a continuation run's "auto" badge. The trigger (background
 *  task, a turn typed in the attached terminal, Claude continuing on its own)
 *  isn't stored on the run row — it's named by the run's opening status line
 *  (`CONTINUATION_STATUS_TEXT`) — so the badge stays neutral. */
const CONTINUATION_BADGE_TITLE = "a turn Agetor didn't send — its first status line says what started it";

/** `origin: "agent"` runs: OpenCode began a turn on the task's session on its
 *  own, with no message from the user (a background task finished, say). */
const AGENT_ORIGIN_BADGE_TITLE = "OpenCode started this turn itself — you didn't send a message";

const ThinkingBlock = memo(function ThinkingBlock({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const expand = useCallback(() => setOpen(true), []);
  useExpandOnJump(rootRef, expand);
  const preview = text.length > 120 ? text.slice(0, 120) + "…" : text;
  return (
    <div ref={rootRef} className="rounded-md border border-border/40 bg-muted/30 px-2 py-1.5">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-1 text-left text-[10px] uppercase tracking-wide text-muted-foreground hover:text-foreground"
      >
        <span>{open ? "▼" : "▶"}</span>
        <span>thinking</span>
      </button>
      <div className="mt-1 whitespace-pre-wrap text-[11px] italic text-muted-foreground">
        {open ? text : preview}
      </div>
    </div>
  );
});

// `<Badge>` renders a `<div>`, invalid inside the `<button>` header below
// (button only permits phrasing content) — these two spots use a plain
// `<span>` styled via `badgeVariants` instead.
const SECONDARY_BADGE_CLASS = badgeVariants({ variant: "secondary" });

/** Tool-call card with input rendered per-tool, plus the matched result
 *  collapsed underneath (expand to read full output). Special-cases:
 *  AskUserQuestion + ExitPlanMode get prominent styling because the user
 *  *needs to act on them* — claude is blocked waiting for an answer that
 *  agetor's UI doesn't otherwise prompt for. */
const ToolUseBlock = memo(function ToolUseBlock({
  call,
  result,
  cursorWait,
}: {
  call: ParsedToolUse;
  result?: ParsedToolResult;
  /** Pending Cursor ask for this tool id, when the card is still open. */
  cursorWait?: { delivery?: "live" | "restart-followup"; followupCause?: "restart" | "child-exit" };
}) {
  const summary = formatToolInputSummary(call.name, call.input);
  const isInteractive = call.name === "AskUserQuestion" || call.name === "askQuestionToolCall" || call.name === "ExitPlanMode";
  const cursorAsk = call.name === "askQuestionToolCall";
  // No card means the question was answered, skipped, or cancelled. Keep
  // the block collapsible, and do not say Cursor is still waiting.
  const cursorFooter = cursorAsk && !result ? cursorAskToolFooter(cursorWait) : null;
  const [open, setOpen] = useState(false);
  const [resultOpenSignal, setResultOpenSignal] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const expand = useCallback(() => {
    setOpen(true);
    setResultOpenSignal((s) => s + 1);
  }, []);
  useExpandOnJump(rootRef, expand);
  // `resultOpenSignal` only means anything for the ONE `ToolResultBody` mount
  // that follows the jump that set it — since it's conditionally mounted
  // (only while `expanded`), a stale signal ≥1 would force-open the result
  // fold on every future expand of this same card (collapse → re-expand)
  // even without a fresh jump. Clearing it back to 0 on collapse makes it
  // one-shot per jump.
  useEffect(() => {
    if (!open) setResultOpenSignal(0);
  }, [open]);
  const forcedOpen = cursorAsk ? cursorFooter !== null : isInteractive && !result;
  const expanded = open || forcedOpen;
  // MCP convention: `mcp__<server>__<tool>`. The server name is always the
  // first segment after the `mcp__` prefix; everything after the next `__`
  // is the literal tool name (which itself may contain `__`). We rebuild
  // the tool half via `slice(1).join("__")` so deep names survive.
  const mcpParts = call.name.startsWith("mcp__") ? call.name.slice(5).split("__") : null;
  const Icon = toolIcon(call.name);
  return (
    <div
      ref={rootRef}
      className={cn(
        "rounded-md border bg-card",
        isInteractive ? "border-primary/60 ring-1 ring-primary/40" : "border-border/60",
      )}
    >
      <button
        type="button"
        disabled={forcedOpen}
        onClick={() => {
          if (window.getSelection()?.toString()) return;
          setOpen((o) => !o);
        }}
        aria-expanded={expanded}
        className={cn(
          "flex w-full select-text items-center gap-2 px-2 py-1.5 text-left text-[11px] hover:bg-muted/30",
          expanded && "border-b border-border/40",
        )}
      >
        {!forcedOpen && (
          <span className="shrink-0 text-muted-foreground" aria-hidden>{expanded ? "▼" : "▶"}</span>
        )}
        <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        {mcpParts && mcpParts.length >= 2 ? (
          <span className="flex items-center gap-1 font-mono">
            <span className={cn(SECONDARY_BADGE_CLASS, "px-1.5 py-0 text-[10px]")}>mcp · {mcpParts[0]}</span>
            <span className="font-medium">{mcpParts.slice(1).join("__")}</span>
          </span>
        ) : (
          <span className="font-mono font-medium">{call.name}</span>
        )}
        {call.title && (
          <span className="ml-2 min-w-0 truncate text-muted-foreground" data-testid="tool-use-title">{call.title}</span>
        )}
        {call.serverSide && (
          <span className={cn(SECONDARY_BADGE_CLASS, "px-1 py-0 text-[9px] uppercase")}>server</span>
        )}
        {summary && <span className="truncate text-muted-foreground">· {summary}</span>}
        {!expanded && result?.isError && <span className="shrink-0 text-destructive">· error</span>}
      </button>
      {expanded && (
        <>
          <ToolInputBody name={call.name} input={call.input} />
          {result && <ToolResultBody result={result} openSignal={resultOpenSignal} />}
        </>
      )}
      {forcedOpen && (
        <div
          className="border-t border-primary/40 bg-primary/10 px-2 py-1.5 text-[11px] text-foreground"
          data-testid={cursorAsk ? "cursor-ask-waiting" : undefined}
        >
          {call.name === "AskUserQuestion"
            ? "Claude is asking — answer it in the card above (its text box takes a note with an option, or your own answer)."
            : cursorAsk
              ? cursorFooter
              : "Claude is waiting for plan approval — use the card above. To reject or request changes, press Stop, then send a message."}
        </div>
      )}
    </div>
  );
});

// `PlanStatusBadge` lives in ./PlanDialog.tsx (imported above) — same
// three-state vocabulary (`pending` / `approved` / `superseded`) shared by
// `PlanCard` below and the PlanDialog header, defined once so both agree.

/** Highlighted card standing in for the generic `ToolUseBlock` whenever a
 *  `tool_use` event's id matches a detected Cursor plan — replaces the
 *  collapsed "createPlanToolCall" tool call entirely rather than nesting
 *  inside it, since the plan IS the notable event here, not incidental tool
 *  output. Same `border-primary/60 ring-1 ring-primary/40` prominence
 *  `ToolUseBlock` gives AskUserQuestion/ExitPlanMode while `pending` — a
 *  resolved plan (approved/superseded) keeps the ring so the card stays
 *  findable when scrolling back through history, but drops the "needs you"
 *  urgency via the badge alone. */
const PlanCard = memo(function PlanCard({
  plan,
  onOpenPlan,
}: {
  plan: TaskPlan;
  onOpenPlan?: (planId: string) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onOpenPlan?.(plan.id)}
      className={cn(
        "flex w-full items-center gap-2 rounded-md border bg-card px-2 py-1.5 text-left text-[11px] hover:bg-muted/30",
        plan.status === "pending" ? "border-primary/60 ring-1 ring-primary/40" : "border-border/60",
      )}
    >
      <ClipboardList className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 flex-1 truncate font-medium">{plan.name ?? "Implementation plan"}</span>
      <PlanStatusBadge status={plan.status} />
      <span className="shrink-0 text-muted-foreground">View plan →</span>
    </button>
  );
});

const ToolResultBlock = memo(function ToolResultBlock({ result }: { result: ParsedToolResult | null }) {
  if (!result) return null;
  return (
    <div className="rounded-md border border-border/40 bg-muted/20">
      <div className="border-b border-border/30 px-2 py-1 text-[10px] uppercase tracking-wide text-muted-foreground">
        tool result (orphan)
      </div>
      <ToolResultBody result={result} />
    </div>
  );
});

// `ExternalLink` lives in ./md-components.tsx (imported above) — shared by
// the markdown link renderer there and the two direct uses in this file.

/** Tiny labeled-row helper for tool input bodies. Keeps the markup terse. */
function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-2 text-[11px]">
      <span className="w-16 shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 flex-1 break-words">{children}</span>
    </div>
  );
}

/**
 * Long-content body with a per-card "Show more / Show less" toggle. Used
 * for any tool field that can be arbitrarily long — plan bodies, file
 * contents, edit diffs, subagent prompts, etc. Defaults to a ~12-line
 * preview, expandable to full content. The `className` prop controls the
 * code-block tint per use site (red for diff `-`, green for `+`, neutral).
 */
function ExpandableBlock({
  text,
  prefix,
  className,
  previewLimit = 600,
}: {
  text: string;
  prefix?: string;
  className?: string;
  previewLimit?: number;
}) {
  const [open, setOpen] = useState(false);
  const full = (prefix ?? "") + text;
  const isLong = full.length > previewLimit;
  return (
    <div className="mt-1">
      <pre
        className={cn(
          "overflow-auto whitespace-pre-wrap break-words rounded p-1.5 font-mono text-[10px]",
          className ?? "bg-muted/40",
          // Collapsed view caps at ~12 lines via max-height so a
          // monstrous file content doesn't dominate the panel.
          !open && "max-h-48",
        )}
      >
        {open || !isLong ? full : full.slice(0, previewLimit) + "…"}
      </pre>
      {isLong && (
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          className="mt-0.5 text-[10px] uppercase tracking-wide text-muted-foreground hover:text-foreground"
        >
          {open ? "Show less" : `Show more (${full.length.toLocaleString()} chars)`}
        </button>
      )}
    </div>
  );
}

function ToolInputBody({ name, input }: { name: string; input: unknown }) {
  // Per-tool pretty rendering. Anything not specifically handled falls
  // through to a collapsed JSON block at the bottom.
  if (name === "Bash" && isRecord(input) && typeof input.command === "string") {
    return (
      <div className="px-2 py-1.5">
        <pre className="overflow-auto whitespace-pre-wrap rounded bg-muted/40 p-1.5 font-mono text-[11px]">
          <span className="select-none text-muted-foreground">$ </span>{input.command}
        </pre>
        {typeof input.description === "string" && input.description && (
          <div className="pt-1 text-[10px] text-muted-foreground">{input.description}</div>
        )}
        {input.run_in_background === true && (
          <Badge variant="secondary" className="mt-1 px-1.5 py-0 text-[9px] uppercase">background</Badge>
        )}
      </div>
    );
  }
  if ((name === "Read" || name === "Glob" || name === "LS") && isRecord(input)) {
    const target = (input.file_path ?? input.path ?? input.pattern) as string | undefined;
    const offset = input.offset, limit = input.limit;
    return target ? (
      <div className="px-2 py-1.5 font-mono text-[11px]">
        <span className="break-all">{target}</span>
        {(typeof offset === "number" || typeof limit === "number") && (
          <span className="ml-2 text-[10px] text-muted-foreground">
            {typeof offset === "number" ? `from line ${offset}` : ""}
            {typeof limit === "number" ? ` · ${limit} lines` : ""}
          </span>
        )}
      </div>
    ) : <RawJsonBody input={input} />;
  }
  if ((name === "Write" || name === "Edit" || name === "NotebookEdit") && isRecord(input) && typeof input.file_path === "string") {
    return (
      <div className="px-2 py-1.5">
        <div className="mb-1 break-all font-mono text-[11px]">{input.file_path}</div>
        {typeof input.old_string === "string" && (
          <ExpandableBlock
            text={input.old_string}
            prefix="- "
            className="bg-destructive/10 text-destructive"
          />
        )}
        {typeof input.new_string === "string" && (
          <ExpandableBlock
            text={input.new_string}
            prefix="+ "
            className="bg-success/10 text-success"
          />
        )}
        {typeof input.content === "string" && (
          <ExpandableBlock text={input.content} />
        )}
        {input.replace_all === true && (
          <Badge variant="secondary" className="mt-1 px-1.5 py-0 text-[9px] uppercase">replace all</Badge>
        )}
      </div>
    );
  }
  if (name === "Grep" && isRecord(input)) {
    return (
      <div className="space-y-1 px-2 py-1.5">
        <Field label="pattern">
          <code className="rounded bg-muted/40 px-1 font-mono">{String(input.pattern ?? "")}</code>
        </Field>
        {typeof input.path === "string" && <Field label="in"><span className="font-mono">{input.path}</span></Field>}
        {typeof input.glob === "string" && <Field label="glob"><span className="font-mono">{input.glob}</span></Field>}
        {typeof input.type === "string" && <Field label="type"><span className="font-mono">{input.type}</span></Field>}
        {typeof input.output_mode === "string" && <Field label="mode"><span className="font-mono">{input.output_mode}</span></Field>}
      </div>
    );
  }
  if ((name === "Agent" || name === "Task") && isRecord(input)) {
    return (
      <div className="space-y-1 px-2 py-1.5">
        {typeof input.subagent_type === "string" && (
          <Field label="subagent">
            <Badge variant="secondary" className="px-1.5 py-0 font-mono text-[10px]">{input.subagent_type}</Badge>
          </Field>
        )}
        {typeof input.description === "string" && (
          <Field label="task"><span className="text-foreground">{input.description}</span></Field>
        )}
        {typeof input.prompt === "string" && (
          <ExpandableBlock text={input.prompt} previewLimit={400} />
        )}
      </div>
    );
  }
  if (name === "TodoWrite" && isRecord(input) && Array.isArray(input.todos)) {
    return (
      <ul className="space-y-0.5 px-2 py-1.5 text-[11px]">
        {(input.todos as Array<Record<string, unknown>>).map((t, i) => (
          <li key={i} className="flex items-start gap-2">
            <span className="shrink-0 text-muted-foreground">
              {t.status === "completed" ? "✓" : t.status === "in_progress" ? "→" : "○"}
            </span>
            <span className={cn(t.status === "completed" && "line-through text-muted-foreground")}>
              {String(t.content ?? "")}
            </span>
          </li>
        ))}
      </ul>
    );
  }
  if (name === "askQuestionToolCall") {
    const ask = cursorAskFromToolUse({ name, input });
    if (ask) {
      return (
        <div className="px-2 py-1.5 text-[11px]" data-testid="cursor-ask-tool-body">
          {ask.title ? <div className="mb-1 font-medium">{ask.title}</div> : null}
          {ask.questions.map((q, i) => (
            <div key={q.id || i} className={cn(i > 0 && "mt-2 border-t border-border/30 pt-2")}>
              <div className="font-medium">{q.text}</div>
              <ul className="mt-1 space-y-0.5">
                {q.options.map((o, oi) => (
                  <li key={`${o.id}:${oi}`} className="text-muted-foreground">
                    · <span className="font-medium text-foreground">{cursorAskOptionChoiceLabel(o, q.options)}</span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      );
    }
  }
  if (name === "AskUserQuestion" && isRecord(input) && Array.isArray(input.questions)) {
    return (
      <div className="px-2 py-1.5 text-[11px]">
        {(input.questions as Array<Record<string, unknown>>).map((q, i) => (
          <div key={i} className={cn(i > 0 && "mt-2 border-t border-border/30 pt-2")}>
            <div className="font-medium">{String(q.question ?? "")}</div>
            {Array.isArray(q.options) && (
              <ul className="mt-1 space-y-0.5">
                {(q.options as Array<Record<string, unknown>>).map((o, j) => (
                  <li key={j} className="text-muted-foreground">
                    · <span className="font-medium text-foreground">{String(o.label ?? "")}</span>
                    {typeof o.description === "string" && <> — {o.description}</>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))}
      </div>
    );
  }
  if (name === "ExitPlanMode" && isRecord(input) && typeof input.plan === "string") {
    return (
      <div className="px-2 py-1.5">
        <ExpandableBlock text={input.plan} previewLimit={600} />
      </div>
    );
  }
  // Claude-code's deferred-tool discovery — surfaces the *next* tool claude
  // wants to call. Useful breadcrumb for understanding why a particular tool
  // suddenly appeared mid-session.
  if (name === "ToolSearch" && isRecord(input)) {
    return (
      <div className="space-y-1 px-2 py-1.5">
        <Field label="query">
          <code className="rounded bg-muted/40 px-1 font-mono">{String(input.query ?? "")}</code>
        </Field>
        {typeof input.max_results === "number" && (
          <Field label="max"><span className="font-mono">{input.max_results}</span></Field>
        )}
      </div>
    );
  }
  if (name === "WebFetch" && isRecord(input)) {
    // Whitelist http/https before rendering as a clickable anchor.
    // Without this, a `javascript:`-scheme URL would execute in the
    // webview's CSP context on click — narrow but real XSS vector since
    // claude is steered by the user's prompt.
    const rawUrl = typeof input.url === "string" ? input.url : null;
    const safeUrl = rawUrl && /^https?:\/\//i.test(rawUrl) ? rawUrl : null;
    return (
      <div className="space-y-1 px-2 py-1.5">
        {rawUrl && (
          <Field label="url">
            {safeUrl ? (
              <ExternalLink className="font-mono" href={safeUrl}>{safeUrl}</ExternalLink>
            ) : (
              <span className="font-mono text-muted-foreground" title="non-http(s) URL — rendered as plain text for safety">{rawUrl}</span>
            )}
          </Field>
        )}
        {typeof input.prompt === "string" && (
          <Field label="prompt"><ExpandableBlock text={input.prompt} previewLimit={240} /></Field>
        )}
      </div>
    );
  }
  if (name === "WebSearch" && isRecord(input)) {
    return (
      <div className="space-y-1 px-2 py-1.5">
        <Field label="query">
          <code className="rounded bg-muted/40 px-1 font-mono">{String(input.query ?? "")}</code>
        </Field>
        {Array.isArray(input.allowed_domains) && input.allowed_domains.length > 0 && (
          <Field label="allow">
            <span className="flex flex-wrap gap-1">
              {(input.allowed_domains as unknown[]).map((d, i) => (
                <Badge key={i} variant="outline" className="px-1.5 py-0 font-mono text-[10px]">{String(d)}</Badge>
              ))}
            </span>
          </Field>
        )}
        {Array.isArray(input.blocked_domains) && input.blocked_domains.length > 0 && (
          <Field label="block">
            <span className="flex flex-wrap gap-1">
              {(input.blocked_domains as unknown[]).map((d, i) => (
                <Badge key={i} variant="destructive" className="px-1.5 py-0 font-mono text-[10px]">{String(d)}</Badge>
              ))}
            </span>
          </Field>
        )}
      </div>
    );
  }
  if (name === "SlashCommand" && isRecord(input) && typeof input.command === "string") {
    return (
      <pre className="overflow-auto whitespace-pre-wrap rounded bg-muted/40 px-2 py-1.5 font-mono text-[11px]">
        {input.command}
      </pre>
    );
  }
  if (name === "Skill" && isRecord(input)) {
    return (
      <div className="space-y-1 px-2 py-1.5">
        {typeof input.skill === "string" && (
          <Field label="skill">
            <Badge variant="secondary" className="px-1.5 py-0 font-mono text-[10px]">{input.skill}</Badge>
          </Field>
        )}
        {typeof input.args === "string" && input.args && (
          <Field label="args"><span className="whitespace-pre-wrap">{truncateString(input.args, 240)}</span></Field>
        )}
      </div>
    );
  }
  if ((name === "BashOutput" || name === "KillShell") && isRecord(input) && typeof input.shell_id === "string") {
    return (
      <div className="px-2 py-1.5 font-mono text-[11px]">shell {input.shell_id}</div>
    );
  }
  return <RawJsonBody input={input} />;
}

function RawJsonBody({ input }: { input: unknown }) {
  // Strings come through when legacy truncated tool-input JSON couldn't be
  // repaired; render them raw rather than re-JSON-stringifying (which would
  // wrap the whole thing in quotes and escape every inner `"` — exactly
  // what the user saw).
  const body = typeof input === "string"
    ? input
    : JSON.stringify(input, null, 2);
  return (
    <pre className="max-w-full overflow-x-auto whitespace-pre-wrap break-words px-2 py-1.5 font-mono text-[10px] text-muted-foreground">
      {body}
    </pre>
  );
}

function ToolResultBody({ result, openSignal = 0 }: { result: ParsedToolResult; openSignal?: number }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const expand = useCallback(() => setOpen(true), []);
  useExpandOnJump(rootRef, expand);
  // `openSignal` covers the mount-order gap the document-level listener above
  // can't: when a jump expands a collapsed `ToolUseBlock`, this component
  // doesn't exist yet to catch the bubbling `EXPAND_EVENT`, so `ToolUseBlock`
  // also bumps this counter (in its own jump-expand callback) and hands it
  // down as a prop — safe for the memo'd tree since it originates from
  // `ToolUseBlock`'s own local state, not from the `blocks` memo. A mount
  // with `openSignal > 0` opens the fold immediately; incrementing (rather
  // than a boolean) means a repeat jump to the same block re-opens it even
  // if the user had since collapsed it manually.
  useEffect(() => {
    if (openSignal) setOpen(true);
  }, [openSignal]);
  const text = stringifyResult(result.content);
  const isLong = text.length > 280;
  const preview = isLong ? text.slice(0, 280) + "…" : text;
  return (
    <div ref={rootRef} className={cn("border-t border-border/40", result.isError && "bg-destructive/10")}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-1 px-2 py-1 text-left text-[10px] uppercase tracking-wide text-muted-foreground hover:text-foreground"
      >
        <span>{open ? "▼" : "▶"}</span>
        <span>{result.isError ? "error result" : "result"}</span>
      </button>
      {result.retention?.trimmed === true && (
        <div className="px-2 pb-1 text-[10px] text-muted-foreground" data-testid="tool-result-trimmed">
          {retentionTrimNote(result.retention)}
        </div>
      )}
      <pre className="max-h-96 overflow-auto whitespace-pre-wrap px-2 pb-1.5 font-mono text-[11px]">
        {open || !isLong ? text : preview}
      </pre>
    </div>
  );
}

function stringifyResult(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    // claude returns content as an array of blocks ({type:"text",text:"…"})
    // for tools that return rich output (eg the Agent tool's report).
    return content
      .map((b) => (isRecord(b) && typeof b.text === "string" ? b.text : JSON.stringify(b)))
      .join("\n");
  }
  return content === undefined ? "" : JSON.stringify(content, null, 2);
}

function truncateString(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + "…" : s;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Lucide icon for a tool name. Picks something semantically close —
 * Bash → Terminal, Read → FileText, Write → FilePlus, … — and falls
 * back to a generic Wrench for tools we don't have a specific icon for
 * yet. Used by ToolUseBlock's header.
 */
function toolIcon(name: string): ComponentType<{ className?: string; "aria-hidden"?: boolean }> {
  switch (name) {
    case "Bash":
    case "BashOutput":
    case "KillShell":
      return Terminal;
    case "Read":
    case "NotebookRead":
      return FileText;
    case "Write":
      return FilePlus;
    case "Edit":
    case "NotebookEdit":
      return FilePenLine;
    case "LS":
      return Folder;
    case "Glob":
    case "Grep":
    case "ToolSearch":
      return Search;
    case "Agent":
    case "Task":
      return Bot;
    case "TodoWrite":
      return ListTodo;
    case "AskUserQuestion":
      return HelpCircle;
    case "ExitPlanMode":
    case "createPlanToolCall":
    case "copilot_plan":
      return ClipboardList;
    case "WebFetch":
    case "WebSearch":
      return Globe;
    case "SlashCommand":
      return Slash;
    case "Skill":
      return Sparkles;
    case "SendUserFile":
      return Paperclip;
    default:
      // MCP tools get their own icon so the user can spot "this is a
      // third-party server's tool" at a glance.
      if (name.startsWith("mcp__")) return Plug;
      return Wrench;
  }
}

/** One-line summary of a tool call's input, shown next to the tool name in
 *  the card header so a collapsed log is still scannable. */
function formatToolInputSummary(name: string, input: unknown): string {
  if (!isRecord(input)) return "";
  if (name === "Bash" && typeof input.command === "string") return truncateString(input.command, 80);
  if ((name === "Read" || name === "Glob" || name === "LS") && (typeof input.file_path === "string" || typeof input.path === "string" || typeof input.pattern === "string")) {
    return String(input.file_path ?? input.path ?? input.pattern);
  }
  if ((name === "Write" || name === "Edit" || name === "NotebookEdit") && typeof input.file_path === "string") return input.file_path;
  if (name === "Grep" && typeof input.pattern === "string") return String(input.pattern);
  if ((name === "Agent" || name === "Task") && typeof input.description === "string") return input.description;
  if (name === "AskUserQuestion" && Array.isArray(input.questions) && input.questions.length > 0) {
    const q0 = input.questions[0] as Record<string, unknown>;
    return typeof q0?.question === "string" ? truncateString(q0.question, 80) : `${input.questions.length} question(s)`;
  }
  if (name === "ExitPlanMode" || name === "createPlanToolCall" || name === "copilot_plan") return "plan ready for approval";
  if (name === "TodoWrite" && Array.isArray(input.todos)) {
    const todos = input.todos as Array<Record<string, unknown>>;
    const done = todos.filter((t) => t.status === "completed").length;
    return `${done}/${todos.length} done`;
  }
  if (name === "ToolSearch" && typeof input.query === "string") return truncateString(input.query, 80);
  if (name === "WebFetch" && typeof input.url === "string") return truncateString(input.url, 80);
  if (name === "WebSearch" && typeof input.query === "string") return truncateString(input.query, 80);
  if (name === "SlashCommand" && typeof input.command === "string") return truncateString(input.command, 80);
  if (name === "Skill" && typeof input.skill === "string") return String(input.skill);
  if ((name === "BashOutput" || name === "KillShell") && typeof input.shell_id === "string") return String(input.shell_id);
  // SentFilesCard renders the real card whenever `parseSentFilesToolUse`
  // accepts the input; this only backstops the orphan/unknown-shape case
  // where the card declines (see the tool_use case in RunEventList).
  if (name === "SendUserFile" && Array.isArray(input.files)) return `${input.files.length} file(s)`;
  // MCP tools: the header already shows `mcp · server / tool` via a Badge
  // pair, so we leave the summary empty to avoid double-labeling.
  return "";
}

/**
 * Compact summary of the task's saved configuration. Behavioural fields
 * (agent / mode / model / effort) become inline selects whenever the task is
 * idle — running / blocked tasks render the same values as plain text with a
 * "stop the run to edit" hint, mirroring how the workdir lock works in the
 * EditTaskDialog. Project / isolation / branch / base are always read-only
 * here — those touch worktree setup that isn't safe to mutate on the fly.
 */
function TaskDetails({
  task,
  agents,
  harnesses,
  stacks,
  limitStates,
  agentProfileDisplay,
  agentProfileForCard,
  onOpenSettingsAgents,
  agentModels,
  harnessModels,
  onRefreshModels,
  homeDir,
  onTaskFieldsChanged,
  liveBranch,
  repoStatusFor,
  onViewPullRequest,
  hasRun,
}: {
  task: Task;
  agents: AgentStatus[];
  harnesses: Harness[];
  /** Stacks + cooldowns: a stacked task's account picker lists only its
   *  stack's members, with position and a cooling mark (D18). */
  stacks: HarnessStack[];
  limitStates: HarnessLimitState[];
  /** Resolved agent-profile chip data for this task (`null` when the task
   *  was never bound to a profile) — see `RunPanelBody`'s own computation,
   *  reused here so the lock/hint/Detach affordances below and the header
   *  chip never disagree on the profile's name / deleted state. */
  agentProfileDisplay: TaskProfileDisplay | null;
  /** The richer live-or-snapshot object `AgentProfileCard` itself renders
   *  from (model/effort/mode/instructions/skills) — same object the header
   *  chip uses (`RunPanelBody`'s `agentProfileForCard`), reused here for the
   *  Agent row's chip so the two never disagree. `null` alongside
   *  `agentProfileDisplay` when the task was never bound to a profile. */
  agentProfileForCard: AgentProfile | AgentProfileSnapshot | null;
  /** "Manage agents…" — the bound-profile hint's sibling link into Settings. */
  onOpenSettingsAgents: (profileId?: string) => void;
  agentModels: AgentModelMap;
  harnessModels: Record<string, { id: string; label?: string }[]>;
  onRefreshModels: (harnessId?: string) => Promise<void>;
  homeDir: string;
  /** Optimistically merges partial task fields into the parent's `tasks`
   *  state — used by Detach below so the unlock is visible immediately
   *  instead of waiting for the next 2s poll. */
  onTaskFieldsChanged?: (taskId: string, partial: Partial<Task>) => void;
  /** Branch the worktree has checked out right now (the panel's 5 s
   *  git-status poll), `null` when unknown/detached. When it differs from
   *  `task.branch` the Branch row splits into "Checked out" + "Task branch". */
  liveBranch: string | null;
  /** One repository's live status from the panel's batched multi-repo git
   *  status poll (`null` when unknown) — the Repositories rows read each
   *  repository's live branch and whether its checkout is readable. */
  repoStatusFor: (name: string) => TaskGitStatus | null;
  /** The panel's in-app PR view (same handler as the header's PR button). */
  onViewPullRequest: (input: { projectPath: string; prUrl: string }) => void;
  /** Whether this task has ever run — see the call site's doc comment
   *  (`RunPanelBody`) for how this is derived. Threaded through to
   *  `AgentProfileDetailsDialog`'s status line only. */
  hasRun: boolean;
}) {
  // Spins the Model row's ↻ button while a manual `onRefreshModels` probe is
  // in flight for this task's harness — mirrors NewTaskForm's affordance.
  const [refreshingModels, setRefreshingModels] = useState(false);
  // A task bound to an agent profile (plan D5) locks the four dropdowns
  // (+ speed, cursor max) regardless of run state — only Detach unlocks them.
  // `runningLock` alone (the pre-existing rule) still gates the Detach
  // button itself, so a bound task can't be detached mid-run.
  const runningLock = task.column === "running" || task.column === "blocked";
  const profileLock = task.agentProfileId != null;
  const editable = !runningLock && !profileLock;
  // Title / prompt / type editor (the same dialog the board's context menu
  // opens). Keyed by task id so a switch can never render the new task's
  // fields under the old dialog; reset on a task switch because RunPanel —
  // and this component — stay mounted across one. Also close it if the task
  // becomes live or archived while it is open.
  const detailsEditable = canEditTaskDetails(task);
  const [detailsEditorTaskId, setDetailsEditorTaskId] = useState<string | null>(null);
  useEffect(() => {
    setDetailsEditorTaskId(null);
  }, [task.id]);
  useEffect(() => {
    if (!detailsEditable) setDetailsEditorTaskId(null);
  }, [detailsEditable]);
  const [detaching, setDetaching] = useState(false);
  // "Remove from task" for one repository of a multi-repository task (issue
  // #291). The busy marker is stamped with the task id, so a switch to
  // another task mid-request can't leave that task's buttons disabled
  // (`TaskDetails` is not remounted per task).
  const confirm = useConfirm();
  const [removingRepo, setRemovingRepo] = useState<{ taskId: string; name: string } | null>(null);
  const removingHere = removingRepo !== null && removingRepo.taskId === task.id;
  const multiRepo = isMultiRepoTask(task);
  const removeBlockReason = multiRepo ? removeRepositoryBlockReason(task) : null;
  const removeRepository = async (repo: TaskRepository) => {
    const taskId = task.id;
    const copy = removeRepositoryConfirmCopy(repo);
    const ok = await confirm({
      title: copy.title,
      description: (
        <div className="space-y-1">
          {copy.lines.map((line) => <p key={line}>{line}</p>)}
        </div>
      ),
      confirmLabel: copy.confirmLabel,
      variant: "destructive",
    });
    if (!ok) return;
    setRemovingRepo({ taskId, name: repo.name });
    try {
      const updated = await api.removeTaskRepository(taskId, repo.name);
      // Merge only what the removal changed, keyed by the task it was sent
      // for (`onTaskFieldsChanged` merges by id, so a task switch mid-request
      // is safe); the panel drops a tab that pointed at the removed repository.
      onTaskFieldsChanged?.(taskId, removalMergeFields(updated));
      toast.success(`Removed ${repo.name} from this task`, {
        description: repo.branch ? `Branch ${repo.branch} was kept.` : undefined,
      });
    } catch (e) {
      toast.error(`Couldn't remove ${repo.name}`, { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setRemovingRepo((cur) => (cur?.taskId === taskId && cur.name === repo.name ? null : cur));
    }
  };
  // Agent-details modal (plan D2), opened by clicking the chip in the Agent
  // row below. Closed defensively if the task becomes unbound while open —
  // Detach clears `task.agentProfileId`/`agentProfile` out from under it, and
  // a still-open dialog would otherwise render a suddenly-empty snapshot.
  const [profileDialogOpen, setProfileDialogOpen] = useState(false);
  useEffect(() => {
    if (profileDialogOpen && !profileLock) setProfileDialogOpen(false);
  }, [profileDialogOpen, profileLock]);
  const detachProfile = async () => {
    setDetaching(true);
    try {
      const updated = await api.detachTaskAgentProfile(task.id);
      // Merge the returned task's cleared `agentProfileId`/`agentProfile`
      // back optimistically — don't wait for the parent's 2s task poll
      // (`App.tsx`) to unlock the dropdowns. Only these two fields, never
      // the whole snapshot (would revert a concurrent optimistic patch).
      onTaskFieldsChanged?.(task.id, {
        agentProfileId: updated.agentProfileId,
        agentProfile: updated.agentProfile,
      });
    } catch (e) {
      toast.error("Couldn't detach agent", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setDetaching(false);
    }
  };
  const kind = harnessKindOf(task.agent, harnesses);
  // `harnessKindOf` falls back to claude-code while the harness list doesn't
  // hold the task's harness yet (still loading, or a harness added since the
  // last poll). The effort/speed/max-mode cascades below must not PATCH the
  // task under that guessed kind — on a loaded run that cleared an fx task's
  // stored speed tier the moment the panel opened.
  const harnessKnown = harnesses.some((h) => h.id === task.agent);
  const selectedStatus = agents.find((a) => a.harnessId === task.agent);

  const save = async (patch: Partial<Task>) => {
    try {
      // An account switch is never replayed after a lost response: the core
      // copies the transcript before answering, and `taskPatchFailureToast`
      // tells the user the switch may have landed.
      const updated = await api.updateTask(
        task.id,
        patch,
        typeof patch.agent === "string" ? { retry: false } : undefined,
      );
      if (typeof patch.agent === "string") {
        // Show the new account at once rather than the old one until the next
        // 2 s poll (only the fields a switch owns, never the whole snapshot).
        onTaskFieldsChanged?.(task.id, {
          agent: updated.agent,
          harnessState: updated.harnessState,
          mode: updated.mode,
          model: updated.model,
          effort: updated.effort,
          speed: updated.speed,
          maxMode: updated.maxMode,
        });
      }
    } catch (e) {
      // A dropdown PATCH stays quiet: the parent's poll picks the row back up
      // on the next 2s tick and the dropdown reverts on its own. An account
      // switch (`agent`) shows the server's reason instead — a refused
      // same-stack move would otherwise look like a click that did nothing
      // (`taskPatchFailureToast`, review N8).
      const failure = taskPatchFailureToast(patch, e);
      if (failure) toast.error(failure.title, { description: failure.description });
    }
  };

  // Memoized so the merge (curated ∪ discovered, rule 1–7) only re-runs when
  // one of its actual inputs changes, not on every streamed-event render.
  // Declared before the effort memos below because they read from it —
  // per rule 8/rule 7, effort discovery must go through the same
  // logged-out-distrusting merge the Model picker uses, not the raw
  // discovered list.
  const modelOptions = useMemo(
    () => mergedModels(
      kind,
      task.agent,
      agentModels,
      harnessModels,
      task.model ?? DEFAULT_MODEL[kind],
      selectedStatus?.loggedIn ?? null,
    ),
    [kind, task.agent, agentModels, harnessModels, task.model, selectedStatus?.loggedIn],
  );

  // Effort is per (agent, model) — e.g. xhigh isn't valid for Sonnet 4.6,
  // and Haiku 4.5 doesn't accept the effort param at all. When the user picks
  // a model that no longer supports the saved effort, drop it back to the
  // kind's default effort (if supported) or null when the model is the
  // Haiku-style "no effort" case. Same pattern as the new-task form.
  //
  // The CLI's own discovered per-model efforts (when reported) win over the
  // curated table for what the picker OFFERS — see `supportedEfforts`'s
  // third argument. But the cascade below deliberately checks the wider
  // `retainableEfforts` union (discovered ∪ curated), not just what's
  // offered right now: a discovery refresh that happens to omit an id (e.g.
  // `none`, which Codex's own `model/list` never lists even though the API
  // accepts it) must not silently PATCH away an effort the user already
  // chose. Only an effort neither source supports triggers the fallback.
  //
  // Reads from `modelOptions` (the merged rows), not the raw
  // `harnessModels`/`agentModels` maps — `mergeModelOptions` already applies
  // rule 7 (a logged-out harness's discovered catalog is untrustworthy), and
  // this is the single source that distrust must flow through.
  const supportedEffortsForModel = useMemo(
    () => effortOptionsFor(kind, task.model, modelOptions),
    [kind, task.model, modelOptions],
  );
  const allowedEfforts = useMemo(
    () => new Set(supportedEffortsForModel.map((o) => o.id)),
    [supportedEffortsForModel],
  );
  // `task.effort` rides along so OpenCode keeps a stored variant while its
  // model's variants are still unknown (see `retainableEfforts`).
  const retainable = useMemo(
    () => retainableEffortsFor(kind, task.model, modelOptions, task.effort),
    [kind, task.model, modelOptions, task.effort],
  );
  // Mirrors `mergeModelOptions` rule 6: a task's current effort can be
  // retained (kept valid by the cascade above) without being one the picker
  // would otherwise offer — e.g. a discovery refresh that omits `none`.
  // Built from the offered rows (which already include any effort the CLI
  // reported that agetor has no row for) in display order, with the retained
  // one slotted in by `orderEfforts` rather than appended last, so a retained
  // `ultra` still sorts above `Low`; the "kept as you chose it" hint names the
  // harness the task is actually running on instead of hardcoding "Codex".
  const effortSelectOptions = useMemo(() => {
    const harnessLabel = harnesses.find((h) => h.id === task.agent)?.label ?? kind;
    const retained =
      task.effort && !allowedEfforts.has(task.effort) && retainable.has(task.effort) ? task.effort : null;
    if (!retained) return supportedEffortsForModel;
    const retainedRow = {
      id: retained,
      label: effortLabelFor(retained),
      hint: `Not in ${harnessLabel}'s discovered effort menu — kept as you chose it.`,
      unlisted: true,
    };
    const byId = new Map<string, { id: string; label: string; hint?: string; unlisted?: boolean }>(
      supportedEffortsForModel.map((o) => [o.id, o] as const),
    );
    byId.set(retained, retainedRow);
    const ordered = orderEfforts([...supportedEffortsForModel.map((o) => o.id), retained]);
    return ordered.map((id) => byId.get(id)!);
  }, [allowedEfforts, retainable, task.effort, harnesses, task.agent, kind, supportedEffortsForModel]);
  const maxModeAvailable = kind === "cursor" && cursorModelSupportsMaxMode(task.model);
  // Speed tiers for the task's model: cursor's come from its variant map,
  // fx's, codex's and claude's only from discovery (the merged row's flags,
  // rule 8), every other kind offers `off` only.
  const speedOptions = useMemo(
    () => speedOptionsFor(kind, task.model ?? DEFAULT_MODEL[kind], task.effort, modelOptions),
    [kind, task.model, task.effort, modelOptions],
  );
  const speedNotice = speedNoticeFor(kind, task.model ?? DEFAULT_MODEL[kind], task.speed, modelOptions);
  // Fast is a launch flag: a change to a running task lands on the next spawn.
  const speedNote = kind === "claude-code" || kind === "codex" ? "Applies on the next run." : undefined;
  useEffect(() => {
    // A profile-bound task's effort is owned by the profile, not this
    // cascade — mutating it here would PATCH a field the profile lock is
    // supposed to keep the user's hands off (see the `profileLock`/`editable`
    // rule above).
    if (task.agentProfileId != null) return;
    if (!harnessKnown) return;
    if (task.effort && retainable.has(task.effort)) return;
    if (supportedEffortsForModel.length === 0) {
      if (task.effort !== null) void save({ effort: null });
      return;
    }
    const fallback = resolveDefaultEffort(kind, task.model, modelOptions) ?? supportedEffortsForModel[0]!.id;
    if (task.effort !== fallback) void save({ effort: fallback });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allowedEfforts, retainable, task.effort, supportedEffortsForModel, task.agentProfileId, harnessKnown]);
  useEffect(() => {
    // Same profile-lock guard as the effort cascade above — `speed`/`maxMode`
    // are also profile-owned fields once bound.
    if (task.agentProfileId != null) return;
    // fx is never cleared here: its tiers come from discovery alone, which
    // may not be ready yet (or omit flags a moment), so a stored tier the
    // model doesn't list stays and renders as the picker's "(not offered)"
    // segment — the driver posts a breadcrumb and runs without it. Only a
    // user model change resets it (`onModelChange`).
    if (kind === "fx" || !harnessKnown) return;
    if (task.speed !== "off" && !speedOptions.includes(task.speed)) void save({ speed: "off" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, speedOptions, task.speed, task.agentProfileId, harnessKnown]);
  useEffect(() => {
    if (task.agentProfileId != null) return;
    if (!harnessKnown) return;
    if (task.maxMode && !maxModeAvailable) void save({ maxMode: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [maxModeAvailable, task.maxMode, task.agentProfileId, harnessKnown]);

  // The account PATCH awaits the transcript copy (seconds on a long
  // conversation): the picker is disabled and says "Switching…" meanwhile.
  // Tagged with the task id so another task's panel never inherits it.
  const [switchingAgentFor, setSwitchingAgentFor] = useState<string | null>(null);
  const switchingAgent = switchingAgentFor === task.id;
  // Cooling marks are time-based: a slow tick lets an expired cooldown drop
  // off the picker without waiting for `limitStates` to change.
  const [pickerNow, setPickerNow] = useState(() => Date.now());
  useEffect(() => {
    if (limitStates.length === 0) return;
    setPickerNow(Date.now());
    const t = setInterval(() => setPickerNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, [limitStates]);
  const pickerOptions = useMemo(
    () => stackPickerOptions({ task, stacks, harnesses, agents, limitStates, now: pickerNow }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [task.agent, task.model, stacks, harnesses, agents, limitStates, pickerNow],
  );

  const onAgentChange = (nextId: string) => {
    if (nextId === task.agent || switchingAgent) return;
    // Switching to another KIND wipes the current mode / model / effort
    // context — those ids belong to the old harness's kind option set. Reset
    // to the new harness's kind defaults (DEFAULT_MODEL + DEFAULT_EFFORT) and
    // let the user re-pick if they want something specific. A same-kind
    // switch sends only `{ agent }` (`agentSwitchPatch`). Sent as one PATCH
    // so the server-side reconcile only fires once.
    const nextHarness = harnesses.find((h) => h.id === nextId);
    const id = task.id;
    setSwitchingAgentFor(id);
    void save(agentSwitchPatch({
      nextId,
      currentKind: harnessKnown ? kind : null,
      nextKind: nextHarness?.kind ?? null,
      kindDefaults: () => kindDefaultsFor(nextId),
    })).finally(() => {
      setSwitchingAgentFor((cur) => (cur === id ? null : cur));
    });
  };

  const kindDefaultsFor = (nextId: string) => {
    const nextKind = harnessKindOf(nextId, harnesses);
    // Antigravity's default is per harness (sign-in class), not per kind.
    const nextMode = antigravityStartMode(antigravityClassOf(harnesses.find((h) => h.id === nextId)), defaultModeFor(nextKind));
    // Same merged-rows source `modelOptions` reads from (rule 7's
    // logged-out distrust), but for the harness being switched TO rather
    // than the task's current one.
    const nextLoggedIn = agents.find((a) => a.harnessId === nextId)?.loggedIn ?? null;
    const nextDiscovered = harnessModels[nextId] ?? agentModels[nextKind] ?? [];
    const nextModel = resolveDefaultModel(nextKind, nextDiscovered, nextLoggedIn);
    const nextModelRows = mergedModels(nextKind, nextId, agentModels, harnessModels, nextModel, nextLoggedIn);
    const nextEffort = resolveDefaultEffort(nextKind, nextModel, nextModelRows);
    return { mode: nextMode, model: nextModel, effort: nextEffort, speed: "off" as const, maxMode: false };
  };

  const onModelChange = (model: string) => {
    // Speed reset rule (plan §3.1): drop a stored tier to `off` only on a
    // user model change, and only when the new model's tiers are actually
    // known — the model is in this harness's discovered catalog and that
    // catalog is trusted (rule 7: not a logged-out harness) — and exclude
    // it. Cursor's own clear runs in the effect above.
    if (task.speed !== "off") {
      const discovered = harnessModels[task.agent] ?? agentModels[kind] ?? [];
      if (
        speedTiersKnown(kind, discovered, selectedStatus?.loggedIn ?? null)
        && discovered.some((m) => m.id === model)
        && !speedOptionsFor(kind, model, task.effort, modelOptions).includes(task.speed)
      ) {
        void save({ model, speed: "off" });
        return;
      }
    }
    void save({ model });
  };

  const modeOptions = supportedModes(kind, task.model);
  // A stored `task.mode === null` resolves at spawn/display time via the
  // single shared `defaultModeFor(kind)` (`AGENT_OPTIONS[kind].modes[0]?.id
  // ?? "auto"`, `shared/types.ts`) — every driver's `buildCommand` now
  // resolves a null mode the same way, so this dropdown's fallback and the
  // actual spawn default can't drift apart. For every kind except fx this is
  // `"auto"`, because `modes[0]` IS `"auto"`. fx is the one exception: 0.0.8
  // reordered `AGENT_OPTIONS.fx.modes` to put `yolo` ("Full access") first —
  // per the owner's explicit call in `docs/plans/fx-recovery-follow-ups.md`
  // §3.6, a null-mode fx row now spawns (and this dropdown shows) "Full
  // access", not "auto", superseding the earlier no-silent-escalation rule.
  // Antigravity's default is per harness: Auto on a Google account, Full access
  // on an API key or Enterprise (docs/architecture/harness-antigravity.md).
  //
  // `defaultModeFor(kind)` is a kind-wide default and doesn't know about
  // per-model mode denials (`MODEL_MODE_DENY`) — `modeOptions` above already
  // filtered those out. Every deny list is empty today, so this guard is
  // latent, but the <Select> below must never be handed a value with no
  // matching <option>, so fall back to the first still-offered mode (or, in
  // the pathological all-denied case, a hardcoded safe default) rather than
  // trusting the kind-wide default blindly.
  const preferred = antigravityStartMode(antigravityClassOf(harnesses.find((h) => h.id === task.agent)), defaultModeFor(kind));
  const nullModeFallback = modeOptions.some((m) => m.id === preferred)
    ? preferred
    : (modeOptions[0]?.id ?? "bypass");
  // Hint-line name fallback (finding F1-1): prefer the resolved display's
  // name, then the raw frozen snapshot's own name, and only fall back to
  // "an unknown agent" copy when neither yields anything — never interpolate
  // an empty quoted name into the sentence.
  const agentProfileHintName = agentProfileDisplay?.name || task.agentProfile?.name || null;
  // Action-cluster gate (finding F1-1): a task can be locked
  // (`task.agentProfileId != null`) with no readable snapshot AND no
  // matching live profile — malformed snapshot JSON, or a retired harness
  // kind — in which case `agentProfileForCard` is null even though the row
  // is very much bound to *something*. Gating on `profileLock` in addition
  // to `agentProfileDisplay` (which is itself already non-null whenever
  // `profileLock` is true — see `resolveTaskProfileDisplay`) keeps the
  // Detach/Manage affordances reachable in that case instead of stranding
  // the user behind a "None" row they can't escape.
  const showAgentProfileActions = profileLock || agentProfileDisplay != null;

  return (
    <>
      {/* The Details tab's panel. It scrolls on its own inside the tab body,
          the flex item that gives up height first, so the send box below the
          tabs stays on screen. */}
      <div
        data-testid="task-details-scroll"
        role="tabpanel"
        id="task-panel-tabpanel-details"
        aria-labelledby="task-panel-tab-details"
        className="min-h-0 flex-1 overflow-y-auto"
      >
      <div className="px-4 py-3 text-xs">
        <div data-testid="task-details-body" className="space-y-3">
          <div>
            <div className="flex items-center justify-between gap-2">
              <div className="text-[10px] uppercase tracking-wide text-muted-foreground">Prompt</div>
              {detailsEditable && (
                <Button
                  size="sm"
                  variant="outline"
                  className="h-6 gap-1 px-2 text-[10px]"
                  data-testid="task-details-edit"
                  aria-label="Edit task details"
                  onClick={() => setDetailsEditorTaskId(task.id)}
                >
                  <Pencil className="size-3" /> Edit
                </Button>
              )}
            </div>
            <p className="mt-1.5 max-h-[40vh] overflow-y-auto whitespace-pre-wrap rounded-md border border-border/60 bg-muted/30 p-3 text-xs leading-relaxed">{renderLinkified(task.prompt)}</p>
          </div>

          {!editable && (
            <p
              className="text-[10px] italic text-muted-foreground"
              data-testid={profileLock ? "task-agent-profile-hint" : undefined}
            >
              {profileLock
                ? (agentProfileHintName
                  ? `Bound to agent "${agentProfileHintName}" — detach to edit.`
                  : "Bound to an unknown agent — detach to edit.")
                : "Stop the run to change agent / mode / model / effort."}
            </p>
          )}

          <div className="text-[10px] uppercase tracking-wide text-muted-foreground">Settings</div>
          <dl className="grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-1.5 text-[11px]">
            <dt className="text-muted-foreground">Agent</dt>
            <dd className="min-w-0">
              {showAgentProfileActions ? (
                <div className="flex flex-wrap items-center gap-2">
                  {agentProfileForCard ? (
                    <button
                      type="button"
                      data-testid="task-agent-profile-open"
                      aria-haspopup="dialog"
                      aria-expanded={profileDialogOpen}
                      aria-label="View agent details"
                      onClick={() => setProfileDialogOpen(true)}
                      className="min-w-0 max-w-full rounded-full transition-opacity hover:opacity-80"
                    >
                      <AgentProfileCard
                        variant="chip"
                        profile={agentProfileForCard}
                        harnesses={harnesses}
                        deleted={agentProfileDisplay?.deleted ?? true}
                      />
                    </button>
                  ) : (
                    <span data-testid="task-agent-profile-unknown" className="text-warning">
                      Unknown agent
                    </span>
                  )}
                  {/* A step or helper task's profile is frozen — the parent
                      pipeline snapshotted it at run start (D8/D9,
                      docs/plans/pipelines.md), and there's no live task for
                      the user to re-edit afterward, so Detach is hidden
                      rather than offered and disabled. */}
                  {!task.pipelineParentId && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-6 px-2 text-[10px]"
                      data-testid="task-agent-profile-detach"
                      disabled={runningLock || detaching}
                      onClick={() => void detachProfile()}
                    >
                      Detach
                    </Button>
                  )}
                  <button
                    type="button"
                    data-testid="task-agent-profile-manage"
                    onClick={() => onOpenSettingsAgents()}
                    className="text-[10px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                  >
                    Manage agents…
                  </button>
                </div>
              ) : (
                <span data-testid="task-agent-profile-none" className="text-muted-foreground">
                  None
                </span>
              )}
            </dd>

            <dt className="text-muted-foreground">Harness</dt>
            <dd className="min-w-0">
              {editable ? (
                <div className="flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <AgentSelect
                      value={task.agent}
                      harnesses={harnesses}
                      agents={agents}
                      stacks={stacks}
                      stackOptions={pickerOptions}
                      disabled={switchingAgent}
                      onChange={onAgentChange}
                    />
                  </div>
                  {switchingAgent && (
                    <span className="shrink-0 text-[10px] text-muted-foreground" data-testid="task-agent-switching">
                      Switching…
                    </span>
                  )}
                </div>
              ) : (
                <span className="inline-flex items-center gap-1">
                  <AgentIcon kind={kind} className="size-3" />{" "}
                  {harnesses.find((h) => h.id === task.agent)?.label ?? task.agent}
                </span>
              )}
            </dd>

            <dt className="text-muted-foreground">Mode</dt>
            <dd className="min-w-0">
              {editable ? (
                <CompactSelect
                  value={task.mode ?? nullModeFallback}
                  options={modeOptions}
                  onChange={(mode) => void save({ mode })}
                />
              ) : (
                <span>{task.mode ?? "—"}</span>
              )}
            </dd>

            <dt className="flex items-center gap-1 text-muted-foreground">
              Model
              {editable && (
                <Tooltip label="Refresh model list">
                  <button
                    type="button"
                    aria-label="Refresh model list"
                    data-testid="refresh-models-details"
                    disabled={refreshingModels}
                    className={cn(
                      "text-muted-foreground hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50",
                      refreshingModels && "animate-spin",
                    )}
                    onClick={async () => {
                      setRefreshingModels(true);
                      try {
                        await onRefreshModels(task.agent);
                      } catch {
                        // The SSE / ready-retry paths also refetch.
                      } finally {
                        setRefreshingModels(false);
                      }
                    }}
                  >
                    <RefreshCw className="size-3" />
                  </button>
                </Tooltip>
              )}
            </dt>
            <dd className="min-w-0">
              {editable ? (
                <CompactSelect
                  value={task.model ?? DEFAULT_MODEL[kind]}
                  options={modelOptions}
                  onChange={onModelChange}
                />
              ) : (
                <span>{task.model ? modelDisplayName(kind, task.model, modelOptions) : "—"}</span>
              )}
            </dd>

            <dt className="text-muted-foreground">Effort</dt>
            <dd className="min-w-0">
              {editable ? (
                <CompactSelect
                  value={task.effort ?? ""}
                  options={effortSelectOptions}
                  onChange={(effort) => void save({ effort })}
                  disabled={supportedEffortsForModel.length === 0}
                  placeholder="n/a"
                />
              ) : (
                <span>{task.effort ?? "—"}</span>
              )}
            </dd>

            {kind === "cursor" && (maxModeAvailable || task.maxMode) && (
              <>
                <dt className="text-muted-foreground">Max Mode</dt>
                <dd className="min-w-0">
                  {editable ? (
                    <Switch
                      checked={task.maxMode}
                      onCheckedChange={(maxMode) => void save({ maxMode })}
                      disabled={!maxModeAvailable}
                      aria-label="Use Cursor Max Mode context"
                    />
                  ) : (
                    <span>{task.maxMode ? "on" : "off"}</span>
                  )}
                </dd>
              </>
            )}

            {(speedOptions.length > 1 || task.speed !== "off") && (
              <>
                <dt className="text-muted-foreground">Speed</dt>
                <dd className="min-w-0">
                  <SpeedPicker
                    testId="task-speed"
                    size="xs"
                    options={speedOptions}
                    value={task.speed}
                    onChange={(speed) => void save({ speed })}
                    disabled={!editable}
                    {...speedNotice}
                    {...(speedNote ? { note: speedNote } : {})}
                  />
                </dd>
              </>
            )}

            {task.crewReason && (
              <>
                <dt className="text-muted-foreground">Prepared because</dt>
                <dd className="[overflow-wrap:anywhere]" data-testid="task-details-reason">{task.crewReason}</dd>
              </>
            )}
            {task.crewId && !task.pipelineParentId && <TaskFollowing key={`follow-${task.id}`} task={task} />}
            <dt className="text-muted-foreground">Repository or folder</dt>
            <dd className="min-w-0 truncate font-mono" title={task.workdir}>
              {abbreviateHome(task.workdir, homeDir)}
            </dd>

            {multiRepo && (
              <>
                <dt className="text-muted-foreground">Repositories</dt>
                <dd className="min-w-0 space-y-1" data-testid="task-details-repositories">
                  {repositoryDetails(task.repositories ?? [], repoStatusFor).map((d) => {
                    const repo = (task.repositories ?? []).find((r) => r.name === d.name)!;
                    const busy = removingHere && removingRepo!.name === d.name;
                    return (
                      <div
                        key={d.name}
                        data-testid={`task-details-repo-${d.name}`}
                        data-repo-problem={d.problem ? "" : undefined}
                        className={cn(
                          "min-w-0 rounded border px-1.5 py-1",
                          d.problem ? "border-warning/50 bg-warning/10" : "border-border/60",
                        )}
                      >
                        <div className="flex min-w-0 items-center justify-between gap-2">
                          <span className="min-w-0 truncate font-mono font-medium">{d.name}</span>
                          <Tooltip align="end" label={removeBlockReason ?? "Detach this repository's checkout and drop it from the task"}>
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-5 shrink-0 px-1.5 text-[10px] text-muted-foreground hover:text-danger"
                              data-testid={`task-details-repo-remove-${d.name}`}
                              disabled={removeBlockReason !== null || removingHere}
                              onClick={() => { void removeRepository(repo); }}
                            >
                              {busy ? "Removing…" : "Remove from task"}
                            </Button>
                          </Tooltip>
                        </div>
                        {d.problem && (
                          <div className="flex items-center gap-1 text-[10px] text-warning" data-testid={`task-details-repo-problem-${d.name}`}>
                            <AlertTriangle className="size-3 shrink-0" aria-hidden /> {d.problem}
                          </div>
                        )}
                        <div className="truncate font-mono text-muted-foreground" title={d.path}>
                          {abbreviateHome(d.path, homeDir)}
                        </div>
                        <div className="truncate font-mono">
                          <span className="text-muted-foreground">branch </span>
                          <span className={d.drifted ? "text-warning" : undefined}>{d.branchText ?? "—"}</span>
                          {d.baseText && <span className="text-muted-foreground"> · base {d.baseText}</span>}
                        </div>
                        <div className="truncate font-mono" title={d.checkoutCreated ? d.checkoutText : undefined}>
                          <span className="text-muted-foreground">checkout </span>
                          {d.checkoutCreated
                            ? abbreviateHome(d.checkoutText, homeDir)
                            : <span className="italic text-muted-foreground">{d.checkoutText}</span>}
                        </div>
                        {d.prs.map((p, n) => (
                          <button
                            key={p.url}
                            type="button"
                            className="block max-w-full truncate text-info underline-offset-2 hover:underline"
                            title={p.url}
                            data-testid={`task-details-repo-pr-${d.name}-${n}`}
                            onClick={() => {
                              if (parsePullNumber(p.url) != null) {
                                onViewPullRequest({ projectPath: repo.worktreePath ?? repo.path, prUrl: p.url });
                              } else {
                                openLink(p.url);
                              }
                            }}
                          >
                            {p.head ? `${p.head} → ${p.base ?? "?"}` : p.url}
                          </button>
                        ))}
                      </div>
                    );
                  })}
                </dd>
              </>
            )}

            <dt className="text-muted-foreground">Isolation</dt>
            <dd className="min-w-0">{task.isolation}</dd>

            {task.branch && (() => {
              const drift = driftOf(task.branch, liveBranch);
              if (!drift.drifted) {
                return (
                  <>
                    <dt className="text-muted-foreground">Branch</dt>
                    <dd className="min-w-0 truncate font-mono">{task.branch}</dd>
                  </>
                );
              }
              return (
                <>
                  <dt className="text-muted-foreground">Checked out</dt>
                  <dd
                    data-testid="task-details-checkout-branch"
                    className={cn(
                      "min-w-0 truncate font-mono",
                      task.branchSource === "existing" ? "text-warning" : undefined,
                    )}
                    title={task.branchSource === "existing" ? "Commits here won't land on the pull request" : undefined}
                  >
                    {drift.live}
                  </dd>
                  <dt className="text-muted-foreground">Task branch</dt>
                  <dd data-testid="task-details-task-branch" className="min-w-0 truncate font-mono">{task.branch}</dd>
                </>
              );
            })()}
            {task.baseRef && (
              <>
                <dt className="text-muted-foreground">Base</dt>
                <dd className="min-w-0 truncate font-mono">{task.baseRef.slice(0, 12)}</dd>
              </>
            )}
            {task.references.length > 0 && (
              <>
                <dt className="text-muted-foreground self-start">Files</dt>
                <dd className="min-w-0">
                  <details open>
                    <summary className="cursor-pointer text-muted-foreground">
                      <span className="font-mono">({task.references.length})</span>{" "}
                      files / folders
                    </summary>
                    <ul className="mt-1 space-y-0.5">
                      {task.references.map((r) => {
                        const Icon = iconForRef(r);
                        return (
                          <li
                            key={r.path}
                            title={r.path}
                            className="flex items-center gap-1"
                          >
                            <Icon className="size-3 shrink-0 opacity-70" />
                            <button
                              type="button"
                              onClick={() =>
                                void api
                                  .openPath({ path: r.path, taskId: task.id })
                                  .catch(() => {})
                              }
                              className="truncate font-mono text-left hover:underline"
                            >
                              {refBasename(r.path)}{r.isDirectory ? "/" : ""}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </details>
                </dd>
              </>
            )}
          </dl>
        </div>
      </div>
      </div>
      <AgentProfileDetailsDialog
        open={profileDialogOpen}
        onClose={() => setProfileDialogOpen(false)}
        task={task}
        display={agentProfileDisplay}
        deleted={agentProfileDisplay?.deleted ?? false}
        hasRun={hasRun}
        harnesses={harnesses}
        onOpenSettingsAgents={onOpenSettingsAgents}
      />
      {detailsEditorTaskId === task.id && (
        <EditTaskDialog
          task={task}
          onClose={() => setDetailsEditorTaskId((cur) => (cur === task.id ? null : cur))}
          onSaved={(updated) => {
            // Merge only the fields the editor owns; the parent's 2 s poll
            // brings the rest of the row along as usual.
            onTaskFieldsChanged?.(updated.id, {
              title: updated.title,
              prompt: updated.prompt,
              taskType: updated.taskType,
              updatedAt: updated.updatedAt,
            });
          }}
        />
      )}
    </>
  );
}

/** The picker rows for a harness's kind: curated models merged with its
 *  CLI-discovered catalog by the shared `buildModelOptions` (the same
 *  composition NewTaskForm and `agetor add` use), so the inline editor
 *  surfaces every model the user can pick. Prefers the per-harness catalog
 *  (keyed by `harnessId`, e.g. `task.agent`) over the kind-level map, which
 *  only exists as a fallback for an older daemon predating
 *  `GET /agent-models/harnesses`. */
function mergedModels(
  kind: AgentKind,
  harnessId: string,
  agentModels: AgentModelMap,
  harnessModels: Record<string, DiscoveredModel[]>,
  selected: string | null,
  loggedIn: boolean | null,
) {
  return buildModelOptions(kind, {
    discovered: harnessModels[harnessId] ?? agentModels[kind] ?? [],
    selected,
    loggedIn,
  });
}

const EFFORT_LABELS: ReadonlyMap<string, string> = new Map(EFFORT_OPTIONS.map((o) => [o.id, o.label] as const));

/** Label for an effort id with no `EFFORT_OPTIONS` row: its id, title-cased. */
function effortLabelFor(id: string): string {
  const known = EFFORT_LABELS.get(id);
  if (known) return known;
  return id.split(/[-_]+/).filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ") || id;
}

function CompactSelect({
  value,
  options,
  onChange,
  disabled,
  placeholder,
}: {
  value: string;
  // `hint`/`unlisted` are optional so plain `{id,label}` rows (every other
  // call site — Mode, Effort) keep compiling unchanged; only the Model row's
  // `mergedModels()` result actually populates them. Mirrors NewTaskForm's
  // `<option title={m.unlisted ? m.hint : undefined}>` so a stale
  // `task.model` no longer in this account's catalog still surfaces its
  // "not in this account's model catalog" explanation on hover here too.
  options: readonly { id: string; label: string; hint?: string; unlisted?: boolean }[];
  onChange: (next: string) => void;
  disabled?: boolean;
  placeholder?: string;
}) {
  return (
    <Select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="h-6 text-[11px]"
      disabled={disabled}
    >
      {options.length === 0 && placeholder ? (
        <option value="">{placeholder}</option>
      ) : (
        options.map((o) => (
          <option key={o.id} value={o.id} title={o.unlisted ? o.hint : undefined}>{o.label}</option>
        ))
      )}
    </Select>
  );
}

function AgentSelect({
  value,
  harnesses,
  agents,
  stacks,
  stackOptions = null,
  disabled = false,
  onChange,
}: {
  /** Current harness id stored on the task. */
  value: string;
  harnesses: Harness[];
  agents: AgentStatus[];
  stacks: HarnessStack[];
  /** A stacked task lists only its stack's members (`stackPickerOptions`,
   *  already labelled with position / cooling / availability); null keeps the
   *  full account list. */
  stackOptions?: { id: string; label: string }[] | null;
  disabled?: boolean;
  onChange: (next: string) => void;
}) {
  const labelId = useId();
  return (
    <>
      <span id={labelId} className="sr-only">Harness account</span>
      <HarnessPicker
        testId="task-harness"
        labelId={labelId}
        triggerClassName="h-6 bg-transparent pr-2 text-2xs"
        popoverMinWidth={240}
        value={value}
        onChange={onChange}
        harnesses={harnesses}
        options={stackOptions}
        agents={agents}
        stacks={stacks}
        disabled={disabled}
        statusTone={(id) => harnessStatusTone(agents.find((a) => a.harnessId === id))}
      />
    </>
  );
}

/* ────────────────────────────────────────────────────────────────────────── *
 * Interaction cards: tool-call approvals + clarifying questions
 * ────────────────────────────────────────────────────────────────────────── */

/** One-line summary for the tool's primary input — Bash → command,
 *  Edit/Write/Read → file_path, others → JSON-stringified, truncated. */
function summarizeToolInput(toolName: string, input: unknown): string {
  if (input && typeof input === "object") {
    const o = input as Record<string, unknown>;
    if (toolName === "Bash" && typeof o.command === "string") return o.command;
    if (typeof o.file_path === "string") return o.file_path;
    if (typeof o.path === "string") return o.path;
  }
  const s = typeof input === "string" ? input : JSON.stringify(input);
  return s.length > 120 ? s.slice(0, 120) + "…" : s;
}

/** The card of whatever an agent asks. `apart`: it stands outside the panel of its task, above the project's chat. `onChat`
 *  quotes it in the message box below. */
export function InteractionCard({ req, onResolved, planMarkdown = null, apart = false, onChat }: {
  req: PendingInteraction;
  onResolved: (id: string) => void;
  planMarkdown?: string | null;
  apart?: boolean;
  onChat?: (quote: string) => void;
}) {
  const chat = onChat && <ChatAboutButton onClick={() => onChat(interactionQuote(req, planMarkdown))} />;
  switch (req.kind) {
    case "ask_questions": return <AskQuestionsCard req={req} onResolved={onResolved} chat={chat} />;
    // A plan's own request holds its text, where there is no transcript to take it from.
    case "tmux_prompt": return <TmuxPromptCard req={req} onResolved={onResolved} planMarkdown={apart ? req.paneText : planMarkdown} apart={apart} chat={chat} />;
    case "fx_permission": return <FxPermissionCard req={req} onResolved={onResolved} chat={chat} />;
  }
}

type AskCardRequest = Extract<PendingInteraction, { kind: "ask_questions" }>;
type AskCardDraft = AskDraft;
const EMPTY_ASK_DRAFT: AskCardDraft = { selected: [], custom: "" };

/** Cards that are a form: option ids and/or typed text per field, validated by
 *  the server against the fields it registered. */
function isFormAsk(source: AskCardRequest["source"]): boolean {
  return source === "opencode" || source === "antigravity";
}

/** Whether question `q` of a `source` card takes typed text. A form card (OpenCode,
 *  Antigravity) says so per field; Claude's and Cursor's questions always do: the
 *  text is a note beside a pick, or a custom answer when nothing is picked. A
 *  question that takes none shows no text box. */
export function askTakesText(source: AskCardRequest["source"], q: { allowCustom?: boolean }): boolean {
  return isFormAsk(source) ? q.allowCustom === true : true;
}

/** Every question needs a pick, or non-blank text where it takes text. This is the
 *  gate for both Review and Submit, whatever the source. */
export function askCardCanSubmit(
  req: Pick<AskCardRequest, "source" | "questions">,
  answers: readonly AskCardDraft[],
): boolean {
  return req.questions.every((q, qi) => askDraftAnswered(answers[qi] ?? EMPTY_ASK_DRAFT, askTakesText(req.source, q)));
}

/** The body the card posts to `POST /ask-questions/:id/answer`. A pick and text
 *  travel together for every source and both question kinds: the receiving side
 *  decides what a note beside a single choice becomes. */
export function askCardAnswerBody(
  req: Pick<AskCardRequest, "source" | "questions">,
  answers: readonly AskCardDraft[],
): { answers: Array<{ selected: string[]; selectedOptionIds?: string[]; custom?: string }> } {
  if (isFormAsk(req.source)) return opencodeAnswerBody(req.questions, answers);
  const cursor = req.source === "cursor";
  return {
    answers: answers.map((a, qi) => {
      const custom = a.custom.trim() || undefined;
      if (!cursor) return { selected: a.selected, custom };
      const picks = cursorAskPicksFromValues(req.questions[qi]?.options ?? [], a.selected);
      return { ...picks, custom };
    }),
  };
}

/** The answer lines of one question on the review step: `→ Red`, then a `Note:`
 *  line below it when there is a note. Line breaks in either are kept. */
export function AskReviewAnswer({ review, qi }: { review: AskAnswerReview; qi: number }) {
  return (
    <>
      <div className="mt-0.5 whitespace-pre-wrap text-[12px] text-primary" data-testid={`ask-questions-review-answer-${qi}`}>
        → {review.lead}
      </div>
      {review.note !== undefined && (
        <div className="mt-0.5 whitespace-pre-wrap text-[12px] text-muted-foreground" data-testid={`ask-questions-review-note-${qi}`}>
          Note: {review.note}
        </div>
      )}
    </>
  );
}

/** The extra handlers of a single-choice radio: picked, it unselects. `picked` is
 *  the render's value, so on the click that picks an option it is still false and
 *  only `onChange` acts, and the browser sends no change for a checked radio.
 *  Space on a checked radio sends no click either (measured in Chromium and
 *  WebKit), so the keyboard route is handled on `keydown`. A fast double-click
 *  is two clicks: on an unpicked option it ends unpicked. */
export function askRadioHandlers(
  picked: boolean,
  unselect: () => void,
): { onClick: () => void; onKeyDown: (e: { key: string; preventDefault: () => void }) => void } {
  return {
    onClick: () => {
      if (picked) unselect();
    },
    onKeyDown: (e) => {
      if (picked && (e.key === " " || e.key === "Spacebar")) {
        e.preventDefault();
        unselect();
      }
    },
  };
}

/** One question's answer as the review step shows it: the lead line (`→ Red`, or
 *  `→ text` when text is the whole answer) and, for a single choice with both a
 *  pick and text, the text as a separate note line below it. */
export interface AskAnswerReview {
  lead: string;
  note?: string;
}

/** The label the review shows for a picked value. The value is what the radio
 *  carries: an option id for Cursor, the form's option value
 *  (`opencodeOptionValue`: the id, else the label) for OpenCode and Antigravity,
 *  and the label for Claude. An unknown value is shown as it is. */
export function askPickLabel(
  source: AskCardRequest["source"],
  options: ReadonlyArray<{ id?: string; label: string }>,
  key: string,
): string {
  if (source === "cursor") {
    const opt = options.find((option) => option.id === key);
    return opt ? cursorAskOptionChoiceLabel(opt, options) : key;
  }
  const opt = isFormAsk(source)
    ? options.find((option) => opencodeOptionValue(option) === key)
    : options.find((option) => option.label === key);
  return opt ? opt.label : key;
}

/** What the review step shows for one question. `pickLabel` turns a picked value
 *  (a label, or an option id) into what the card shows for it. Multiple choice
 *  keeps one line: the picks and the text as one more item. Text the question
 *  doesn't take is not shown, as it isn't sent. */
export function askAnswerReview(
  q: { multiSelect?: boolean; allowCustom?: boolean },
  source: AskCardRequest["source"],
  d: AskCardDraft,
  pickLabel: (value: string) => string,
): AskAnswerReview {
  const text = askTakesText(source, q) ? d.custom.trim() : "";
  const picks = d.selected.map(pickLabel);
  if (q.multiSelect === true) {
    const pieces = text ? [...picks, text] : picks;
    return { lead: pieces.length > 0 ? pieces.join(", ") : "(no answer)" };
  }
  if (picks.length > 0) return text ? { lead: picks.join(", "), note: text } : { lead: picks.join(", ") };
  return { lead: text || "(no answer)" };
}

/**
 * Card for claude's built-in AskUserQuestion (raised by the Claude agent
 * host), and for the Cursor, OpenCode and Antigravity asks (`req.source`).
 * One claude tool call can carry multiple sub-questions; we render each with
 * its own radio/checkbox group + a text box that takes a note next to a pick,
 * or your own answer when nothing is picked. A single Send button at the
 * bottom commits all of them. Every source draws its draft through
 * `src/shared/ask-draft.ts`: picking never touches the text, and clicking the
 * picked radio again (or pressing Space on it) unselects it.
 *
 * The wire format includes rich `options` with descriptions, and the answer
 * round-trip goes through `/ask-questions/:id/answer` — the server plans the
 * keystrokes from the user's picks and drives them into the native modal.
 * A form card (OpenCode, Antigravity) is answered by releasing its driver's
 * awaiter instead.
 */
export function AskQuestionsCard({
  req,
  onResolved,
  chat,
}: {
  req: Extract<PendingInteraction, { kind: "ask_questions" }>;
  onResolved: (id: string) => void;
  /** The button that quotes the card in the message box. */
  chat?: React.ReactNode;
}) {
  // One entry per question. selected = picked option values; custom = the text
  // box (a note beside a pick, or a custom answer when nothing is picked).
  const [answers, setAnswers] = useCardDraft<AskDraft[]>(req.id, "answers", () => emptyOpencodeDrafts(req.questions));
  const [submitting, setSubmitting] = useState(false);
  // Two-phase flow mirroring claude's native modal: answer every question,
  // then a review screen ("✔ Submit" tab) before the final submit.
  const [phase, setPhase] = useCardDraft<"answer" | "review">(req.id, "phase", () => "answer");

  const opencode = req.source === "opencode";
  const form = isFormAsk(req.source);
  const formAgent = req.source === "antigravity" ? "Antigravity" : "OpenCode";
  // OpenCode's optional reason for Skip. The card is keyed by its id, so this
  // starts empty for every new card.
  const [skipReason, setSkipReason] = useCardDraft(req.id, "reason", () => "");

  // Changing a pick never touches the text; a single choice's picked option
  // is unselected by clicking it again (`toggleAskPick`, shared by every card).
  const togglePick = (qi: number, value: string, multi: boolean) => {
    setAnswers((cur) => cur.map((a, i) => (i === qi ? toggleAskPick(a, value, multi) : a)));
  };

  const setCustom = (qi: number, value: string) =>
    setAnswers((cur) => cur.map((a, i) => (i === qi ? { ...a, custom: value } : a)));
  const askCustomSinkId = (qi: number) => `ask-custom:${req.id}:${qi}`;
  const askSkipReasonSinkId = `ask-skip-reason:${req.id}`;
  // Dictated text for the text boxes and the skip reason. Registered for as long
  // as the card exists, so a transcript that finishes after the box left the
  // screen (the review step) still lands in the answer. Like typing, it never
  // touches the pick.
  const dictationAppendRef = useRef<{ custom: (qi: number, text: string) => void; skip: (text: string) => void }>({
    custom: () => {},
    skip: () => {},
  });
  dictationAppendRef.current = {
    custom: (qi, text) => {
      if (!text.trim()) return;
      setAnswers((cur) => cur.map((a, i) => (i === qi ? { ...a, custom: a.custom + formatTranscript(text, "prose", a.custom) } : a)));
    },
    skip: (text) => {
      if (text.trim()) setSkipReason((cur) => cur + formatTranscript(text, "prose", cur));
    },
  };
  useEffect(() => {
    const undo: Array<() => void> = [];
    req.questions.forEach((q, qi) => {
      if (askTakesText(req.source, q)) {
        undo.push(registerSink(`ask-custom:${req.id}:${qi}`, (text) => dictationAppendRef.current.custom(qi, text)));
      }
    });
    if (opencode && req.allowReason === true) {
      undo.push(registerSink(`ask-skip-reason:${req.id}`, (text) => dictationAppendRef.current.skip(text)));
    }
    return () => undo.forEach((f) => f());
  }, [req.id, req.questions, req.source, req.allowReason, opencode]);

  const cursor = req.source === "cursor";
  const lead = req.source === "crew";
  const canSkip = askCanBeSkipped(req.source);
  const agentName = form ? formAgent : cursor ? "Cursor" : lead ? "the orchestrator" : "Claude";

  // Every question needs a pick, or text where the question takes text, before
  // Review or submit.
  const canSubmit = askCardCanSubmit(req, answers);

  // Answering or skipping resolves the card, which takes its answer boxes
  // (and their sinks) with it. A transcript that lands while the answer is in
  // flight is held until it settles, so it ends behind a Copy button instead
  // of vanishing with the card (R-M2); a failed answer keeps the card, and the
  // words go into its box.
  const submitScope = useSubmitScope();
  const answerSinkIds = (): string[] => [
    ...req.questions.map((_q, qi) => askCustomSinkId(qi)),
    askSkipReasonSinkId,
  ];
  const submit = (): Promise<void> => submitScope.track(submitNow, answerSinkIds());
  const skip = (): Promise<void> => submitScope.track(skipNow, answerSinkIds());

  const submitNow = async () => {
    if (!canSubmit || submitting) return;
    setSubmitting(true);
    try {
      const res = await api.answerAskQuestions(req.id, askCardAnswerBody(req, answers));
      // The server resolves the card regardless of outcome, so keeping it up
      // wouldn't let the user retry. A failed delivery gets its own toast so
      // the vanished card isn't silent.
      if (!res.ok) {
        // `delivery` says what was attempted: absent means NOTHING was (the
        // card was already resolved), so that is neutral feedback, not an
        // error and no fresh card is coming.
        if (res.delivery === undefined) {
          toast("This question was already resolved");
        } else {
          toast.error(`Answer didn't reach ${agentName} — resend it from the composer`);
        }
      }
      onResolved(req.id);
    } catch (e) {
      // 409: another request (a double submit, the CLI, the TUI) holds the
      // route's in-flight claim and is answering this card right now. Nothing
      // was sent on our behalf, so this is neutral feedback, and the card
      // goes away — the request that owns it resolves it on the server.
      if (e instanceof ApiError && e.status === 409) {
        toast(e.message || "This question is already being answered");
        onResolved(req.id);
        return;
      }
      // The server validates an answer against the questions it registered
      // (an unknown option, text on a field that takes none, an empty answer).
      // The card stays up so the user can fix it.
      if (e instanceof ApiError && e.status === 400 && canSkip) {
        toast.error(e.message || `${agentName} could not accept this answer`);
        return;
      }
      // The card was settled meanwhile (the turn ended), so there is nothing
      // left to answer.
      if (e instanceof ApiError && e.status === 404 && form) {
        toast("This question was already resolved");
        onResolved(req.id);
        return;
      }
      throw e;
    } finally {
      setSubmitting(false);
    }
  };

  const skipNow = async () => {
    if (submitting || !canSkip) return;
    setSubmitting(true);
    try {
      // Only an OpenCode card carries a reason; empty sends no text at all (the
      // route refuses one on an Antigravity card).
      const res = await api.skipAskQuestions(req.id, opencode ? skipReason : undefined);
      if (!res.ok) toast.error(`Skip didn't reach ${agentName}`);
      onResolved(req.id);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        toast(e.message || "This question is already being answered");
        onResolved(req.id);
        return;
      }
      if (e instanceof ApiError && e.status === 400) {
        toast.error(e.message || "Could not skip");
        return;
      }
      if (e instanceof ApiError && e.status === 404 && form) {
        toast("This question was already resolved");
        onResolved(req.id);
        return;
      }
      throw e;
    } finally {
      setSubmitting(false);
    }
  };

  const heading = phase === "review"
    ? "Review your answers"
    : form
      ? `${formAgent} is asking`
      : cursor
        ? cursorAskCardHeading(req.delivery, req.followupCause)
        : lead
          ? "The orchestrator is asking"
          : "Claude is asking";

  const displayPick = (qi: number, key: string): string =>
    askPickLabel(req.source, req.questions[qi]?.options ?? [], key);

  /** The user's answer to question `qi` for the review screen: `→ Red`, and for
   *  a single choice with text, the text as a `Note:` line below it (text alone
   *  is `→ text`). Cursor picks are option ids; the review shows the label. */
  const answerReview = (qi: number): AskAnswerReview =>
    askAnswerReview(
      req.questions[qi] ?? {},
      req.source,
      answers[qi] ?? EMPTY_ASK_DRAFT,
      (key) => displayPick(qi, key),
    );

  return (
    <div ref={submitScope.ref} className="rounded-md border border-primary/60 bg-card p-3 ring-1 ring-primary/40" data-testid="ask-questions-card">
      <div className="mb-2 flex items-center justify-between">
        <span className="flex items-center gap-1.5 text-[10px] uppercase tracking-wide text-primary" data-testid="ask-questions-title">
          <HelpCircle className="size-3.5" aria-hidden />
          {heading}
        </span>
        <span className="font-mono text-[10px] text-muted-foreground">
          {phase === "review"
            ? "before submitting"
            : req.questions.length === 1 ? "1 question" : `${req.questions.length} questions`}
        </span>
      </div>
      {req.title ? (
        <div className="mb-2 text-[13px] font-medium" data-testid="ask-questions-args-title">
          {renderLinkified(req.title)}
        </div>
      ) : null}

      {phase === "review" ? (
        <>
          <div className="space-y-2">
            {req.questions.map((q, qi) => (
              <div key={qi} className="rounded-md border border-border/40 bg-muted/20 p-2">
                <div className="whitespace-pre-wrap text-[12px] font-medium">{renderLinkified(q.question)}</div>
                <AskReviewAnswer review={answerReview(qi)} qi={qi} />
              </div>
            ))}
          </div>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Button variant="ghost" size="sm" onClick={() => setPhase("answer")} disabled={submitting}>
                ← Back
              </Button>
              {canSkip && !form && (
                <Button variant="ghost" size="sm" data-testid="ask-questions-skip" onClick={() => void skip()} disabled={submitting}>
                  Skip
                </Button>
              )}
              {chat}
            </div>
            <Button onClick={() => void submit()} disabled={!canSubmit || submitting} size="sm">
              {submitting ? "Submitting…" : "Submit answers"}
            </Button>
          </div>
        </>
      ) : (
        <>
          <div className="space-y-3">
            {req.questions.map((q, qi) => (
              <div key={qi} className="rounded-md border border-border/40 bg-muted/20 p-2">
                <div className="mb-1.5 whitespace-pre-wrap text-[13px] font-medium">{renderLinkified(q.question)}</div>
                <div className="space-y-1">
                  {q.options.map((opt, oi) => {
                    const value = form ? opencodeOptionValue(opt) : cursor ? cursorAskOptionValue(opt) : opt.label;
                    const picked = answers[qi]?.selected.includes(value) ?? false;
                    const shown = cursor ? cursorAskOptionChoiceLabel(opt, q.options) : opt.label;
                    return (
                      <label
                        key={`${value}:${oi}`}
                        className={cn(
                          "flex cursor-pointer items-start gap-2 rounded border border-transparent px-1.5 py-1 hover:bg-accent/30",
                          picked && "border-primary/40 bg-primary/10",
                        )}
                      >
                        <input
                          type={q.multiSelect ? "checkbox" : "radio"}
                          name={`q-${req.id}-${qi}`}
                          checked={picked}
                          onChange={() => togglePick(qi, value, Boolean(q.multiSelect))}
                          {...(q.multiSelect ? {} : askRadioHandlers(picked, () => togglePick(qi, value, false)))}
                          className="mt-0.5"
                        />
                        <span className="text-[12px]">
                          <span className="font-medium">{shown}</span>
                          {opt.description && (
                            <span className="block text-[11px] text-muted-foreground">{opt.description}</span>
                          )}
                          {opt.preview && (
                            <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/40 p-1.5 font-mono text-[10px] leading-snug text-muted-foreground">{opt.preview}</pre>
                          )}
                        </span>
                      </label>
                    );
                  })}
                </div>
                {askTakesText(req.source, q) && (() => {
                  const placeholder = askTextPlaceholder(answers[qi] ?? EMPTY_ASK_DRAFT);
                  return (
                    <Textarea
                      value={answers[qi]?.custom ?? ""}
                      onChange={(e) => setCustom(qi, e.target.value)}
                      data-testid={`ask-questions-custom-${qi}`}
                      aria-label={placeholder}
                      placeholder={placeholder}
                      rows={2}
                      className="text-[12px]"
                      wrapperClassName="mt-2"
                      dictate={{ kind: "prose", sinkId: askCustomSinkId(qi) }}
                    />
                  );
                })()}
              </div>
            ))}
          </div>
          {opencode && req.allowReason === true && (
            <div className="mt-3 rounded-md border border-border/40 bg-muted/20 p-2">
              <label className="text-[11px] text-muted-foreground" htmlFor={`ask-skip-reason-${req.id}`}>
                Reason (optional)
              </label>
              <Textarea
                id={`ask-skip-reason-${req.id}`}
                value={skipReason}
                onChange={(e) => setSkipReason(e.target.value)}
                data-testid="ask-questions-skip-reason"
                placeholder="Why you are skipping"
                rows={2}
                className="text-[12px]"
                wrapperClassName="mt-1"
                dictate={{ kind: "prose", sinkId: askSkipReasonSinkId }}
              />
              <p className="mt-1 text-[11px] text-muted-foreground">
                Skip — the agent continues without an answer. A reason you type is sent along with it.
              </p>
            </div>
          )}
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {canSkip && (
                <Button variant="ghost" size="sm" data-testid="ask-questions-skip" onClick={() => void skip()} disabled={submitting}>
                  Skip
                </Button>
              )}
              {chat}
            </div>
            <Button onClick={() => setPhase("review")} disabled={!canSubmit || submitting} size="sm">
              Review answers →
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

/**
 * Card for a prompt the Claude agent host raised — a permission, plan,
 * MCP link or sign-in request. Clicking a choice ships its key
 * (e.g. `"1"`) back to the server, which answers the host's pending request.
 *
 * The card's appearance is intentionally pane-like (monospace, dark
 * background) so it reads as claude's own prompt rather than an
 * agetor-synthesised question.
 */
// claude's TUI keyboard-shortcut footers and working-spinner status line —
// meaningless when answering through agetor's buttons, and they bury the
// actual prompt. Stripped from the scraped pane before display via
// `cleanPromptPane` (see `@/lib/prompt-noise` for the pattern list and the
// rationale for each). Display-only; the parsed choices are unaffected.

export function TmuxPromptCard({
  req,
  onResolved,
  planMarkdown = null,
  apart = false,
  chat,
}: {
  req: Extract<PendingInteraction, { kind: "tmux_prompt" }>;
  onResolved: (id: string) => void;
  /** The button that quotes the card in the message box. */
  chat?: React.ReactNode;
  /** Full markdown for the plan this modal is asking about to proceed with
   *  — `RunEventList`'s `latestPlanMarkdown` (task's latest pending claude
   *  plan, or the latest `ExitPlanMode` tool_use as a fallback). `null` for
   *  every non-plan `TmuxPromptCard` (the `isPlan` branch below is the only
   *  consumer) and, defensively, for a plan modal with no resolvable content
   *  (shouldn't happen in practice — `ExitPlanMode` always carries `input.
   *  plan` — but the card degrades to today's buttons-only behaviour rather
   *  than rendering an empty block). */
  planMarkdown?: string | null;
  /** It stands outside its task's panel, so the message box below is not the task's. */
  apart?: boolean;
}) {
  const [submitting, setSubmitting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const send = async (key: string) => {
    if (submitting) return;
    setSubmitting(key);
    setError(null);
    try {
      // Only clear the card once the server has handled it. Resolving
      // optimistically (the old behaviour) made a failed keystroke briefly
      // hide the card, then the scraper re-detected the still-present modal
      // and re-registered it — the "flicker that stays" the user saw.
      //
      // `{ ok: false }` (HTTP 200) means the prompt was already resolved
      // server-side (scraper auto-cancel, double-click) — the card should
      // just go away, not show an error. Genuine delivery failures come
      // back as 410/500 and throw, landing in the catch below.
      await api.answerTmuxPrompt(req.id, key === "__reject__" ? { reject: true } : { key });
      onResolved(req.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to send choice.");
    } finally {
      setSubmitting(null);
    }
  };
  // ExitPlanMode's native approval modal is a numbered prompt the scraper
  // catches like any other, but it deserves a first-class card (not the raw
  // pane dump) — same polish as the AskUserQuestion card. Detect it by its
  // signature and render labelled buttons plus the plan markdown itself
  // (`planMarkdown`, below) — the plan's `tool_use` event renders as a
  // `PlanCard` summary button now (see `RunEventList`'s `blocks` memo),
  // not an inline expanded body, so this card is the only place the full
  // text is shown at decision time.
  // The folder-trust card of a Claude run (§7.3): every repository it waits on, with "Trust" and "Don't trust".
  const trustView = trustCardView(req);
  // In the panel nobody could answer: the agent has not started.
  if (trustView) return <TrustCard req={req} view={trustView} onResolved={onResolved} chat={apart ? chat : null} />;
  const isPlan = CLAUDE_PLAN_PROMPT_RE.test(req.paneText);
  if (isPlan) {
    const planLabel = (label: string): string => {
      const l = label.toLowerCase();
      if (/auto/.test(l)) return "Approve — auto-accept edits";
      if (/manual/.test(l)) return "Approve — review each edit";
      if (/tell claude/.test(l)) return "Tell Claude what to change";
      if (/^no\b|refine|keep planning/.test(l)) return "Keep planning (don't proceed)";
      return label;
    };
    return (
      <div className="rounded-md border border-primary/60 bg-card p-3 ring-1 ring-primary/40">
        <div className="mb-2 flex items-center gap-1.5 text-[10px] uppercase tracking-wide text-primary">
          <ClipboardList className="size-3.5" aria-hidden /> Claude’s plan is ready
        </div>
        <p className="mb-3 text-[12px] text-muted-foreground">
          Claude finished a plan{planMarkdown ? "" : " (shown above)"} and is ready to execute. How should it proceed?
        </p>
        {planMarkdown && (
          <div className="agetor-md mb-3 max-h-64 overflow-y-auto rounded-md border border-border/40 bg-muted/20 p-2 text-foreground">
            <ReactMarkdown
              remarkPlugins={[remarkGfm]}
              components={ASSISTANT_MD_COMPONENTS}
              urlTransform={MD_URL_TRANSFORM}
            >
              {planMarkdown}
            </ReactMarkdown>
          </div>
        )}
        <div className="flex flex-col gap-1.5">
          {req.choices
            // Only the two "Yes, …" approvals are genuine one-click actions.
            // Claude's own "No, refine with Ultraplan…" jumps to the web and
            // "Tell Claude what to change" opens an inline TUI field a button
            // can't fill — so we offer our own Reject (below) instead, which
            // Esc's the modal and lets the user redirect via the message box.
            .filter((c) => /^yes\b/i.test(c.label.trim()))
            .map((c) => (
              <Button
                key={c.key}
                onClick={() => void send(c.key)}
                size="sm"
                variant="secondary"
                disabled={submitting !== null}
                className="justify-start"
              >
                {submitting === c.key ? "Sending…" : planLabel(c.label)}
              </Button>
            ))}
          <Button
            onClick={() => void send("__reject__")}
            size="sm"
            variant="outline"
            disabled={submitting !== null}
            className="justify-start"
          >
            {submitting === "__reject__" ? "Dismissing…" : "Reject — don’t approve"}
          </Button>
        </div>
        {chat && <div className="mt-2 flex">{chat}</div>}
        <p className="mt-2 text-[11px] text-muted-foreground">
          Rejecting dismisses the plan; then describe your changes in {apart ? "the task" : "the message box below"}.
        </p>
        {error && <p className="mt-2 text-[11px] text-destructive">{error}</p>}
      </div>
    );
  }

  // The card's last line is its address when it is a link card (`claudeLinkCardAddress`); the actions judge it again themselves.
  const linkAddress = claudeLinkCardAddress(req) === null ? null : req.paneText.split("\n").at(-1)!;
  return (
    <div className="rounded-md border border-warning/60 bg-card p-3 ring-1 ring-warning/40">
      <div className="mb-2 flex items-center justify-between">
        <span className="flex items-center gap-1.5 text-[10px] uppercase tracking-wide text-warning">
          <Terminal className="size-3.5" aria-hidden /> Claude is paused on a prompt
        </span>
      </div>
      <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border/40 bg-muted/40 p-2 font-mono text-[11px] leading-snug">
        {cleanPromptPane(req.paneText)}
      </pre>
      {/* An MCP server asks to visit an address: the text above cannot be clicked. The actions say where it goes, or why it is
          not opened, out of the box above, which the server's own words can fill. */}
      {linkAddress !== null && <div className="mt-2"><ClaudeLinkActions url={linkAddress} /></div>}
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        {chat && <span className="mr-auto">{chat}</span>}
        {req.choices.map((c) => {
          // Visual hint only: dim out the "negative" choice so it doesn't
          // sit at equal weight with the primary one. Anchor the regex
          // so labels like "Notify me" or "Nominate" don't accidentally
          // get styled as a destructive action.
          const isNegative = c.key.toLowerCase() === "n"
            || /^(no|reject|cancel|deny|abort|quit)\b/i.test(c.label.trim());
          return (
            <Button
              key={c.key}
              onClick={() => void send(c.key)}
              size="sm"
              variant={isNegative ? "outline" : "secondary"}
              disabled={submitting !== null}
            >
              {submitting === c.key ? "Sending…" : tmuxChoiceLabel(c)}
            </Button>
          );
        })}
      </div>
      {error && (
        <p className="mt-2 text-right text-[11px] text-destructive">{error}</p>
      )}
    </div>
  );
}

/**
 * Card for fx's ACP `session/request_permission` — the ACP-native analog
 * of `TmuxPromptCard` above, but a real in-process RPC awaiter rather than
 * a scraped screen: resolving the interaction (via `answerFxPermission`)
 * directly unblocks fx's turn, so there's no keystroke leg and no
 * "already resolved" scraper race to guard against beyond the ordinary
 * network-failure retry.
 *
 * Shares `AskQuestionsCard`'s card shell (border-primary/ring-primary — a
 * permission gate is closer in weight to a question than a paused-pane
 * warning). Option buttons render fx's own `name`s verbatim: fx documents
 * session-scoped approvals ("Allow for this session") beyond ACP's four
 * canonical `PermissionOptionKind`s, so hardcoding a fixed label set would
 * misrender those.
 */
// Sentinel `submitting` key for the unconditional Dismiss button — distinct
// from any real `optionId` fx could offer, so the two paths' "Sending…"/
// "Dismissing…" labels stay independently addressable.
const FX_DISMISS_SUBMIT_KEY = "__fx_dismiss__";

function FxPermissionCard({
  req,
  onResolved,
  chat,
}: {
  req: Extract<PendingInteraction, { kind: "fx_permission" }>;
  onResolved: (id: string) => void;
  /** The button that quotes the card in the message box. */
  chat?: React.ReactNode;
}) {
  const [submitting, setSubmitting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // OpenCode only: the optional reason sent with Reject. The card is keyed by
  // its id, so this starts empty for every new card.
  const opencode = req.harness === "opencode";
  const antigravity = req.harness === "antigravity";
  // Agetor's own question, not one of a harness: may the agent use this profile.
  const browser = req.harness === "browser";
  const [reason, setReason] = useCardDraft(req.id, "reason", () => "");
  // Dictated text for the reject reason; the sink keeps it when the box leaves
  // the screen while it is being transcribed. Registered for the card's life.
  const rejectReasonSinkId = `permission-reason:${req.id}`;
  const showsReason = opencode && req.allowReason === true;
  useEffect(() => {
    if (!showsReason) return;
    return registerSink(rejectReasonSinkId, (text) => {
      if (text.trim()) setReason((cur) => cur + formatTranscript(text, "prose", cur));
    });
  }, [showsReason, rejectReasonSinkId]);

  // `{ ok: false }` (HTTP 200) means the request was already resolved
  // server-side — a sibling `answer`/`cancel` call won the race — so the
  // card should just go away, not show an error. Mirrors `TmuxPromptCard.
  // send`'s rationale exactly: neither handler branches on the response
  // body's `ok` value, since a non-throwing call means the server has
  // already settled this interaction one way or another; only a genuine
  // delivery failure (410/500, thrown by `api.*`) falls into the catch
  // below and surfaces an error.
  // Answering resolves the card (and its reason box): a transcript that lands
  // meanwhile waits for the answer instead of being inserted and discarded
  // with the card (R-M2).
  const submitScope = useSubmitScope();
  const choose = (optionId: string): Promise<void> => submitScope.track(() => chooseNow(optionId), [rejectReasonSinkId]);
  const chooseNow = async (optionId: string) => {
    if (submitting) return;
    setSubmitting(optionId);
    setError(null);
    try {
      await api.answerFxPermission(req.id, opencode ? opencodePermissionBody(optionId, reason) : { optionId });
      onResolved(req.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to send the answer.");
    } finally {
      setSubmitting(null);
    }
  };

  // Unconditional deny path, independent of whatever options fx offered —
  // answers the request `cancelled`.
  const dismiss = (): Promise<void> => submitScope.track(dismissNow, [rejectReasonSinkId]);
  const dismissNow = async () => {
    if (submitting) return;
    setSubmitting(FX_DISMISS_SUBMIT_KEY);
    setError(null);
    try {
      await api.answerFxPermission(req.id, { cancel: true });
      onResolved(req.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to dismiss.");
    } finally {
      setSubmitting(null);
    }
  };

  const title = req.toolCall.title || req.toolCall.kind || "tool call";

  return (
    <div
      ref={submitScope.ref}
      className="rounded-md border border-primary/60 bg-card p-3 ring-1 ring-primary/40"
      data-testid="permission-card"
      data-harness={req.harness ?? "fx"}
    >
      <div className="mb-2 flex items-center justify-between">
        <span className="flex items-center gap-1.5 text-[10px] uppercase tracking-wide text-primary">
          <ShieldAlert className="size-3.5" aria-hidden />{" "}
          {opencode
            ? req.mode === "plan"
              ? "OpenCode’s Plan agent is requesting permission"
              : "OpenCode is requesting permission"
            : antigravity
              ? "Antigravity asks to do this"
              : req.harness === "cursor"
                ? "Cursor is requesting permission"
              : req.harness === "rovo"
                ? "Rovo is requesting permission"
                : browser
                  ? req.toolCall.toolCallId.startsWith("browser-profile:")
                    ? "The agent asks for your accounts"
                    : req.toolCall.toolCallId.startsWith("service:")
                    ? "The agent asks to use a service"
                    : "The agent asks for a program"
                  : "Fx is requesting permission"}
        </span>
        {/* The agetor mode (`auto`/`ask`) that caused this to surface as a
         *  card — `yolo` auto-allows and never reaches here, so an auto-mode
         *  user seeing this badge knows fx's own LLM review escalated the
         *  call rather than agetor's mode gating it. */}
        {!browser && (
          <Badge variant="outline" className="shrink-0 px-1.5 py-0 text-[9px] uppercase text-muted-foreground">
            {req.mode}
          </Badge>
        )}
      </div>
      <div className="rounded-md border border-border/40 bg-muted/20 p-2">
        <div className="flex items-center gap-1.5 text-[12px] font-medium">
          <span className={browser ? "[overflow-wrap:anywhere]" : "truncate"}>{title}</span>
          {req.toolCall.kind && (
            <Badge variant="outline" className="shrink-0 px-1.5 py-0 text-[9px] uppercase text-muted-foreground">
              {req.toolCall.kind}
            </Badge>
          )}
        </div>
        {req.toolCall.rawInput !== undefined && (
          <pre className={cn("mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-words text-muted-foreground", browser ? "font-sans text-xs" : "rounded bg-muted/40 p-1.5 font-mono text-[10px] leading-snug")}>
            {typeof req.toolCall.rawInput === "string"
              ? req.toolCall.rawInput
              : JSON.stringify(req.toolCall.rawInput, null, 2)}
          </pre>
        )}
      </div>
      {opencode && req.allowReason === true && (
        <div className="mt-3">
          <label className="text-[11px] text-muted-foreground" htmlFor={`perm-reason-${req.id}`}>
            Reason (optional)
          </label>
          <Textarea
            id={`perm-reason-${req.id}`}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            data-testid="permission-reason"
            placeholder="Why you are rejecting this"
            rows={2}
            className="text-[12px]"
            wrapperClassName="mt-1"
            dictate={{ kind: "prose", sinkId: rejectReasonSinkId }}
          />
          <p className="mt-1 text-[11px] text-muted-foreground">
            {OPENCODE_REJECT_REASON_HELP}
          </p>
          {reason.trim().length > 0 && (
            <p className="mt-1 text-[11px] text-warning" data-testid="permission-reason-hint">
              {OPENCODE_REASON_ALLOW_HINT}
            </p>
          )}
        </div>
      )}
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        {chat && <span className="mr-auto">{chat}</span>}
        {/* Defensive only — the driver guards against fx sending a request
         *  with zero options — but if it ever happens, Dismiss is the only
         *  affordance the card offers. */}
        {req.options.length === 0 && (
          <p className="mr-auto text-[11px] text-muted-foreground">fx offered no options</p>
        )}
        {req.options.map((opt) => {
          const isReject = opt.kind?.startsWith("reject") ?? false;
          return (
            <Button
              key={opt.optionId}
              data-testid={`permission-option-${opt.optionId}`}
              onClick={() => void choose(opt.optionId)}
              size="sm"
              variant={isReject ? "outline" : "default"}
              disabled={submitting !== null || (opencode && opencodePermissionOptionBlocked(opt.optionId, reason))}
              title={opencode && opencodePermissionOptionBlocked(opt.optionId, reason) ? OPENCODE_REASON_ALLOW_HINT : undefined}
            >
              {submitting === opt.optionId ? "Sending…" : opt.name}
            </Button>
          );
        })}
        {/* OpenCode's own Reject is the deny path (with or without a reason);
         *  `cancel` is reserved for Stop/delete/driver teardown there. */}
        {!opencode && !browser && (
          <Button
            onClick={() => void dismiss()}
            size="sm"
            variant="outline"
            disabled={submitting !== null}
          >
            {submitting === FX_DISMISS_SUBMIT_KEY ? "Dismissing…" : "Dismiss (reject)"}
          </Button>
        )}
      </div>
      {error && (
        <p className="mt-2 text-right text-[11px] text-destructive">{error}</p>
      )}
    </div>
  );
}
