/**
 * The Git workspace's presentational pieces: the side rail, a list row, the
 * state pill and icon, the PR status strip, the page tabs and the sidebar
 * sections. They own no data: `GitHubDialog.tsx` fetches and passes it in.
 * Contract: docs/architecture/git-workspace.md.
 */
import * as React from "react";
import {
  AlertCircle,
  Bell,
  CheckCircle2,
  CircleCheck,
  CircleDot,
  CircleX,
  ExternalLink,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Inbox,
  Kanban,
  Loader2,
  MessageSquare,
  MessagesSquare,
  Milestone,
  Rocket,
  Tag,
  UserCheck,
  UserRound,
  Workflow,
} from "lucide-react";
import type { GitHubLabel, GitHubListItem, GitHubUser } from "../../../../shared/types.ts";
import type { GitHubPanelKind } from "@/lib/github-dialog-view";
import {
  compactAge,
  displayStateLabel,
  itemDisplayState,
  labelTextColor,
  loginInitials,
  type ChecksSummary,
  type GitItemDisplayState,
  type InboxPreset,
  checksSummaryText,
} from "@/lib/git-workspace";
import { cn } from "@/lib/utils";

const STATE_TONE: Record<GitItemDisplayState, { text: string; pill: string }> = {
  open: { text: "text-success", pill: "bg-success text-success-foreground" },
  draft: { text: "text-muted-foreground", pill: "bg-muted-foreground text-background" },
  merged: { text: "text-merged", pill: "bg-merged text-merged-foreground" },
  closed: { text: "text-danger", pill: "bg-danger text-danger-foreground" },
};

/** The state icon GitHub uses for a PR or an issue in each state. */
export function GitStateIcon({ item, className }: { item: Pick<GitHubListItem, "kind" | "state" | "draft" | "mergedAt">; className?: string }) {
  const state = itemDisplayState(item);
  const cls = cn("size-4 shrink-0", STATE_TONE[state].text, className);
  if (item.kind === "issues") {
    return state === "closed" ? <CircleCheck className={cn(cls, "text-merged")} aria-hidden /> : <CircleDot className={cls} aria-hidden />;
  }
  switch (state) {
    case "merged":
      return <GitMerge className={cls} aria-hidden />;
    case "closed":
      return <GitPullRequestClosed className={cls} aria-hidden />;
    case "draft":
      return <GitPullRequestDraft className={cls} aria-hidden />;
    default:
      return <GitPullRequest className={cls} aria-hidden />;
  }
}

/** A filled, rounded state badge: the first thing a page header shows. */
export function GitStatePill({ item }: { item: Pick<GitHubListItem, "kind" | "state" | "draft" | "mergedAt"> }) {
  const state = itemDisplayState(item);
  // A closed issue is "done", GitHub's purple; a closed PR is "rejected", red.
  const tone = item.kind === "issues" && state === "closed" ? STATE_TONE.merged : STATE_TONE[state];
  return (
    <span
      data-testid="git-state-pill"
      className={cn("inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium", tone.pill)}
    >
      <GitStateIcon item={item} className="size-3.5 text-current" />
      {displayStateLabel(state)}
    </span>
  );
}

function hashHue(login: string): number {
  let h = 0;
  for (let i = 0; i < login.length; i++) h = (h * 31 + login.charCodeAt(i)) % 360;
  return h;
}

/** A round initials avatar. No remote image: it needs no network and no CSP exception. */
export function UserAvatar({ login, size = 20, className }: { login: string; size?: number; className?: string }) {
  const hue = hashHue(login);
  return (
    <span
      aria-hidden
      title={login}
      className={cn("inline-flex shrink-0 select-none items-center justify-center rounded-full font-semibold", className)}
      style={{
        width: size,
        height: size,
        fontSize: Math.max(8, Math.round(size * 0.4)),
        backgroundColor: `hsl(${hue} 55% 45% / 0.18)`,
        color: `hsl(${hue} 55% 40%)`,
        boxShadow: `inset 0 0 0 1px hsl(${hue} 55% 45% / 0.35)`,
      }}
    >
      {loginInitials(login)}
    </span>
  );
}

/** A user line for the sidebar: avatar and login. */
export function UserLine({ user }: { user: Pick<GitHubUser, "login"> }) {
  return (
    <span className="flex min-w-0 items-center gap-2 text-sm">
      <UserAvatar login={user.login} />
      <span className="truncate">{user.login}</span>
    </span>
  );
}

/** A label in its own color, readable on both themes. */
export function LabelChip({ label, size = "sm" }: { label: GitHubLabel; size?: "xs" | "sm" }) {
  const hex = label.color && /^[0-9a-f]{6}$/i.test(label.color) ? label.color : null;
  return (
    <span
      className={cn(
        "inline-flex max-w-[12rem] items-center truncate rounded-full border font-medium leading-none",
        size === "xs" ? "px-1.5 py-0.5 text-3xs" : "px-2 py-1 text-2xs",
        !hex && "border-border bg-muted text-muted-foreground",
      )}
      style={hex ? { backgroundColor: `#${hex}`, borderColor: `#${hex}`, color: labelTextColor(hex) } : undefined}
      title={label.name}
    >
      {label.name}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Side rail
// ---------------------------------------------------------------------------

export interface RailEntry<K extends string> {
  key: K;
  label: string;
  icon: React.ReactNode;
  count?: number | null;
  disabled?: boolean;
  title?: string;
}

function RailButton({
  active,
  label,
  icon,
  count,
  disabled,
  title,
  onClick,
  testId,
}: {
  active: boolean;
  label: string;
  icon: React.ReactNode;
  count?: number | null;
  disabled?: boolean;
  title?: string;
  onClick: () => void;
  testId?: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-current={active ? "page" : undefined}
      data-testid={testId}
      disabled={disabled}
      title={title}
      onClick={onClick}
      className={cn(
        "flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-sm transition-colors",
        active ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
        disabled && "cursor-not-allowed opacity-50 hover:bg-transparent hover:text-muted-foreground",
      )}
    >
      <span className="flex size-4 shrink-0 items-center justify-center [&>svg]:size-4">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {count != null && count > 0 && (
        <span className={cn("shrink-0 rounded-full px-1.5 text-3xs tabular-nums", active ? "bg-background text-foreground" : "bg-muted text-muted-foreground")}>
          {count}
        </span>
      )}
    </button>
  );
}

function RailHeading({ children }: { children: React.ReactNode }) {
  return <div className="px-2.5 pb-1 pt-4 text-3xs font-semibold uppercase tracking-wider text-muted-foreground/80">{children}</div>;
}

export interface GitNavRailProps {
  /** The project picker, rendered by the dialog (it owns the select and its options). */
  projectPicker: React.ReactNode;
  pullsLabel: string;
  /** Which list the main pane shows, or null while a repository section is open. */
  activeList: "pulls" | "issues" | null;
  activeInbox: InboxPreset | null;
  activePanel: GitHubPanelKind | null;
  pullsCount?: number | null;
  issuesCount?: number | null;
  inboxDisabled?: boolean;
  inboxTitle?: string;
  inboxLabels: Record<InboxPreset, string>;
  panels: Array<{ panel: GitHubPanelKind; label: string; disabled?: boolean; title?: string }>;
  onList: (kind: "pulls" | "issues") => void;
  onInbox: (preset: InboxPreset) => void;
  onPanel: (panel: GitHubPanelKind) => void;
  footer?: React.ReactNode;
}

const PANEL_ICONS: Record<GitHubPanelKind, React.ReactNode> = {
  actions: <Workflow />,
  releases: <Rocket />,
  labels: <Tag />,
  milestones: <Milestone />,
  projects: <Kanban />,
  discussions: <MessagesSquare />,
  notifications: <Bell />,
};

const INBOX_ICONS: Record<InboxPreset, React.ReactNode> = {
  "review-requested": <Inbox />,
  assigned: <UserCheck />,
  created: <UserRound />,
};

export function GitNavRail(props: GitNavRailProps) {
  const inboxOrder: InboxPreset[] = ["review-requested", "assigned", "created"];
  return (
    <nav aria-label="Git sections" data-testid="git-nav-rail" className="flex w-56 shrink-0 flex-col border-r border-border/60 bg-muted/20">
      <div className="border-b border-border/60 p-2.5">{props.projectPicker}</div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        <RailButton
          testId="git-rail-pulls"
          active={props.activeList === "pulls" && props.activeInbox === null}
          label={props.pullsLabel}
          icon={<GitPullRequest />}
          count={props.pullsCount}
          onClick={() => props.onList("pulls")}
        />
        <RailButton
          testId="git-rail-issues"
          active={props.activeList === "issues" && props.activeInbox === null}
          label="Issues"
          icon={<CircleDot />}
          count={props.issuesCount}
          onClick={() => props.onList("issues")}
        />
        <RailHeading>For you</RailHeading>
        {inboxOrder.map((preset) => (
          <RailButton
            key={preset}
            testId={`git-rail-inbox-${preset}`}
            active={props.activeInbox === preset && props.activeList !== null}
            label={props.inboxLabels[preset]}
            icon={INBOX_ICONS[preset]}
            disabled={props.inboxDisabled}
            title={props.inboxTitle}
            onClick={() => props.onInbox(preset)}
          />
        ))}
        {props.panels.length > 0 && <RailHeading>Repository</RailHeading>}
        {props.panels.map((p) => (
          <RailButton
            key={p.panel}
            testId={`git-rail-${p.panel}`}
            active={props.activePanel === p.panel}
            label={p.label}
            icon={PANEL_ICONS[p.panel]}
            disabled={p.disabled}
            title={p.title}
            onClick={() => props.onPanel(p.panel)}
          />
        ))}
      </div>
      {props.footer && <div className="border-t border-border/60 p-2.5">{props.footer}</div>}
    </nav>
  );
}

// ---------------------------------------------------------------------------
// List row
// ---------------------------------------------------------------------------

export function GitItemListRow({
  item,
  selected,
  repoBadge,
  onOpen,
  external,
  externalLabel,
  rowRef,
}: {
  item: GitHubListItem;
  selected: boolean;
  repoBadge?: string;
  onOpen: () => void;
  /** The handlers that open its web page. */
  external: Pick<React.DOMAttributes<HTMLButtonElement>, "onClick" | "onContextMenu">;
  externalLabel: string;
  rowRef?: (el: HTMLDivElement | null) => void;
}) {
  const labels = item.labels.slice(0, 3);
  const more = item.labels.length - labels.length;
  return (
    <div
      ref={rowRef}
      data-testid="git-list-row"
      data-selected={selected || undefined}
      className={cn(
        "group relative border-b border-border/50 transition-colors",
        selected ? "bg-accent/70" : "hover:bg-accent/40",
      )}
    >
      {selected && <span aria-hidden className="absolute inset-y-0 left-0 w-0.5 bg-primary" />}
      <button
        type="button"
        aria-label={`#${item.number} ${item.title}`}
        aria-current={selected ? "true" : undefined}
        onClick={onOpen}
        className="flex w-full items-start gap-3 px-4 py-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <GitStateIcon item={item} className="mt-0.5" />
        <span className="min-w-0 flex-1">
          <span className="line-clamp-2 text-sm font-medium leading-snug text-foreground">{item.title}</span>
          <span className="mt-1 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-2xs text-muted-foreground">
            <span className="tabular-nums">#{item.number}</span>
            {item.author && (
              <>
                <span aria-hidden>·</span>
                <span className="truncate">{item.author.login}</span>
              </>
            )}
            <span aria-hidden>·</span>
            <span title={new Date(item.updatedAt).toLocaleString()}>{compactAge(item.updatedAt)}</span>
            {item.kind === "pulls" && item.draft && item.state === "open" && (
              <span className="rounded border border-border/70 px-1 text-3xs uppercase tracking-wide">Draft</span>
            )}
            {repoBadge && (
              <span className="truncate rounded bg-muted px-1.5 text-3xs" title="Repository this item belongs to">
                {repoBadge}
              </span>
            )}
          </span>
          {labels.length > 0 && (
            <span className="mt-1.5 flex flex-wrap gap-1">
              {labels.map((l) => <LabelChip key={l.name} label={l} size="xs" />)}
              {more > 0 && <span className="text-3xs text-muted-foreground">+{more}</span>}
            </span>
          )}
        </span>
        <span className="flex shrink-0 flex-col items-end gap-1.5 pt-0.5">
          {item.assignees.length > 0 && (
            <span className="flex -space-x-1.5">
              {item.assignees.slice(0, 3).map((a) => <UserAvatar key={a.login} login={a.login} size={18} className="ring-2 ring-card" />)}
            </span>
          )}
          {item.comments > 0 && (
            <span className="inline-flex items-center gap-1 text-2xs tabular-nums text-muted-foreground">
              <MessageSquare className="size-3" aria-hidden />
              {item.comments}
            </span>
          )}
        </span>
      </button>
      <button
        type="button"
        aria-label={externalLabel}
        title={externalLabel}
        {...external}
        className="absolute bottom-2 right-3 rounded p-1 text-muted-foreground opacity-0 hover:bg-background hover:text-foreground focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100"
      >
        <ExternalLink className="size-3.5" />
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// PR status strip, tabs and sidebar
// ---------------------------------------------------------------------------

const CHIP_TONE = {
  success: "border-success/40 bg-success/10 text-success",
  danger: "border-danger/40 bg-danger/10 text-danger",
  warning: "border-warning/40 bg-warning/10 text-warning",
  info: "border-info/40 bg-info/10 text-info",
  muted: "border-border bg-muted/40 text-muted-foreground",
} as const;

export type ChipTone = keyof typeof CHIP_TONE;

/** One status chip: clickable when it leads somewhere (a tab). */
export function StatusChip({
  tone,
  icon,
  children,
  onClick,
  testId,
  title,
}: {
  tone: ChipTone;
  icon?: React.ReactNode;
  children: React.ReactNode;
  onClick?: () => void;
  testId?: string;
  title?: string;
}) {
  const cls = cn(
    "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium [&>svg]:size-3.5",
    CHIP_TONE[tone],
    onClick && "cursor-pointer hover:brightness-110",
  );
  return onClick ? (
    <button type="button" className={cls} onClick={onClick} data-testid={testId} title={title}>
      {icon}
      {children}
    </button>
  ) : (
    <span className={cls} data-testid={testId} title={title}>
      {icon}
      {children}
    </span>
  );
}

export function checksChip(summary: ChecksSummary | null, loading: boolean): { tone: ChipTone; icon: React.ReactNode; text: string } {
  if (!summary) {
    return loading
      ? { tone: "muted", icon: <Loader2 className="animate-spin" />, text: "Checking CI…" }
      : { tone: "muted", icon: <AlertCircle />, text: "Checks unknown" };
  }
  switch (summary.overall) {
    case "failed":
      return { tone: "danger", icon: <CircleX />, text: checksSummaryText(summary) };
    case "running":
      return { tone: "info", icon: <Loader2 className="animate-spin" />, text: checksSummaryText(summary) };
    case "passed":
      return {
        tone: "success",
        icon: <CheckCircle2 />,
        text: summary.passed === summary.total ? `All ${summary.total} checks passed` : checksSummaryText(summary),
      };
    default:
      return { tone: "muted", icon: <AlertCircle />, text: "No checks" };
  }
}

export interface DetailTab<K extends string> {
  key: K;
  label: string;
  count?: number | null;
  icon?: React.ReactNode;
  badgeTone?: ChipTone;
}

/** The page's tab bar (Conversation, Commits, Checks, Files changed). */
export function DetailTabs<K extends string>({
  tabs,
  active,
  onChange,
  idPrefix,
}: {
  tabs: Array<DetailTab<K>>;
  active: K;
  onChange: (key: K) => void;
  idPrefix: string;
}) {
  const refs = React.useRef<Array<HTMLButtonElement | null>>([]);
  return (
    <div role="tablist" aria-label="Sections" className="flex gap-1 overflow-x-auto border-b border-border/60 px-6">
      {tabs.map((tab, i) => {
        const selected = tab.key === active;
        return (
          <button
            key={tab.key}
            ref={(el) => { refs.current[i] = el; }}
            type="button"
            role="tab"
            id={`${idPrefix}-tab-${tab.key}`}
            aria-selected={selected}
            aria-controls={`${idPrefix}-panel`}
            tabIndex={selected ? 0 : -1}
            data-testid={`git-tab-${tab.key}`}
            onClick={() => onChange(tab.key)}
            onKeyDown={(e) => {
              if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
              e.preventDefault();
              const next = (i + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
              refs.current[next]?.focus();
              onChange(tabs[next]!.key);
            }}
            className={cn(
              "relative -mb-px flex shrink-0 items-center gap-2 border-b-2 px-3 py-2.5 text-sm transition-colors [&>svg]:size-4",
              selected ? "border-primary font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {tab.icon}
            {tab.label}
            {tab.count != null && (
              <span className={cn("rounded-full px-1.5 text-3xs tabular-nums", tab.badgeTone ? CHIP_TONE[tab.badgeTone] : "bg-muted text-muted-foreground")}>
                {tab.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/** A titled block of the page's right sidebar. */
export function SidebarSection({ title, children, action }: { title: string; children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <section className="border-b border-border/50 py-3 last:border-b-0">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

export function SidebarEmpty({ children }: { children: React.ReactNode }) {
  return <div className="text-xs text-muted-foreground">{children}</div>;
}
