import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Copy, FolderGit2, FolderKanban, GitPullRequest, Import, Minus, Settings, Square, Workflow, X, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { api } from "@/lib/api";
import { isMacPlatform, isWindowsPlatform } from "@/lib/platform";
import { stepHides } from "@/lib/app-bar-fit";
import { buildHarnessBarModel } from "@/lib/harness-bar";
import { cn } from "@/lib/utils";
import iconUrl from "../../../assets/agetor.iconset/icon_32x32@2x.png";
import type { AgentStatus, Harness, HarnessLimitState, HarnessQuota, HarnessStack, Task } from "../../../shared/types.ts";
import { HarnessesButton } from "./HarnessesButton";
import { HarnessesPanel } from "./HarnessesPanel";
import { useAppBarFit } from "./use-app-bar-fit";
import { useBarClock } from "./use-bar-clock";

export interface AppBarProps {
  agents: AgentStatus[];
  harnesses: Harness[];
  stacks: HarnessStack[];
  limitStates: HarnessLimitState[];
  usage: Record<string, HarnessQuota>;
  tasks: Task[];
  /** The v2 project screen is showing: its button reads as pressed. */
  projectsActive: boolean;
  /** The Pipelines page (or a pipeline run) is showing: its button reads as pressed. */
  pipelinesActive: boolean;
  /** Bumped by App when something else took over the screen (a menu action):
   *  closes the panel. */
  dismissNonce: number;
  onOpenGit(): void;
  onOpenImportSessions(): void;
  onOpenWorktrees(): void;
  onToggleProjects(): void;
  onOpenPipelines(): void;
  onOpenSettings(): void;
  onOpenHarnessSettings(): void;
  onOpenStackHistory(stackId: string): void;
  onOpenFailoverTask(taskId: string): void;
  onRefreshUsage(harnessId: string): Promise<void>;
}

interface ActionSpec {
  key: string;
  label: string;
  tooltip: string;
  icon: LucideIcon;
  onClick: () => void;
  testId?: string;
  pressed?: boolean;
}

/** The 32 px px-pinned icon box (D-P1): the bar is 40 px at every UI zoom, so
 *  the control boxes cannot be rem-sized; the glyph inside still scales. */
const ICON_BOX = "h-[32px] w-[32px] shrink-0";

/**
 * Whether a double-click that reached the header's `onDoubleClick` should
 * toggle the window zoom. React events bubble through portals, so the Harnesses
 * panel (portaled to `document.body`) delivers its double-clicks here even
 * though it is not inside the header in the DOM:
 * `header.contains(target)` rejects those. A double-click on a control inside
 * the header (`no-drag`) is rejected too; only empty bar space toggles.
 */
export function isBarZoomDoubleClick(
  header: { contains(node: Node | null): boolean },
  target: EventTarget | null,
): boolean {
  const el = target as (Node & { closest?: (selector: string) => Element | null }) | null;
  if (!el || !header.contains(el)) return false;
  return !el.closest?.(".electrobun-webkit-app-region-no-drag");
}

/**
 * The window app bar.
 *
 * Layout: the traffic lights (`titleBarStyle: "hiddenInset"`, offset in
 * `src/bun/index.ts`) sit in an 80 px left inset; then the logo, the wordmark
 * and the Harnesses button; the action buttons sit at the right. The bar is
 * pinned at 40 px and the inset at 80 px at every UI zoom (the zoom scales the
 * root font size, so the control boxes are px, not rem). Keep `pl-[80px]` and
 * `h-[40px]` in sync with `trafficLightOffset` in `src/bun/index.ts`.
 *
 * Drag: the header is a drag region, so empty bar space moves the window.
 * Only the controls carry `electrobun-webkit-app-region-no-drag` (never a
 * wrapper), and a double-click on empty space zooms the window, as AppKit's
 * title bar does (a click on a control must not).
 *
 * Fit: a hidden, inert copy of the bar at step 0 (the ghost) is measured, and
 * `useAppBarFit` picks the collapse step (wordmark → Harnesses text and count
 * → "until"). Every action button stays in the bar at every width. The ghost renders only through `measure`
 * variants: no testids, names or handlers, so the live bar's locators stay
 * unique. Contract: docs/architecture/app-bar.md.
 */
export const AppBar = memo(function AppBar(p: AppBarProps) {
  const headerRef = useRef<HTMLElement>(null);
  const ghostRef = useRef<HTMLDivElement>(null);
  const step = useAppBarFit(headerRef, ghostRef);
  const hides = stepHides(step);
  const panelId = useId();

  const [panelOpen, setPanelOpen] = useState(false);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [tick, setTick] = useState(0);
  const isMac = isMacPlatform();
  // Windows has no native caption buttons under `titleBarStyle: "hidden"`, so
  // the bar draws them. macOS keeps its traffic lights; Linux keeps the native
  // title bar configured in src/bun/index.ts.
  const isWindows = isWindowsPlatform();
  const [maximized, setMaximized] = useState(false);
  const toggleZoom = useCallback(() => {
    void api.toggleWindowZoom()
      .then((r) => {
        if (typeof r.maximized === "boolean") setMaximized(r.maximized);
      })
      .catch(() => {});
  }, []);
  const bump = useCallback(() => setTick((t) => t + 1), []);

  // `now` is re-read when the data changes (a fresh poll must not be judged by
  // a clock from minutes ago) and when the bar's own timer fires.
  const { agents, harnesses, stacks, limitStates, usage, tasks } = p;
  const now = useMemo(() => Date.now(), [agents, harnesses, stacks, limitStates, usage, tasks, tick]);
  const model = useMemo(
    () => buildHarnessBarModel({ agents, harnesses, stacks, limitStates, usage, tasks }, now),
    [agents, harnesses, stacks, limitStates, usage, tasks, now],
  );
  useBarClock(model.nextChangeAt, panelOpen, tick, bump);

  // Something else took over the screen (a menu action): close our popovers.
  useEffect(() => {
    setPanelOpen(false);
  }, [p.dismissNonce]);

  // The Harnesses button, kept as state (the panel positions itself from it)
  // and as a ref (closing with `restoreFocus` focuses it).
  const anchorRef = useRef<HTMLElement | null>(null);
  const setAnchorEl = useCallback((el: HTMLButtonElement | null) => {
    anchorRef.current = el;
    setAnchor(el);
  }, []);
  const closePanel = useCallback((opts?: { restoreFocus: boolean }) => {
    setPanelOpen(false);
    if (opts?.restoreFocus) anchorRef.current?.focus();
  }, []);

  const actions: ActionSpec[] = [
    {
      key: "projects",
      label: "Projects",
      tooltip: "Projects",
      icon: FolderKanban,
      onClick: p.onToggleProjects,
      testId: "projects-button",
      pressed: p.projectsActive,
    },
    {
      key: "git",
      label: "Git",
      tooltip: "Git pull requests and issues (GitHub, GitLab, Bitbucket)",
      icon: GitPullRequest,
      onClick: p.onOpenGit,
    },
    {
      key: "import",
      label: "Import Claude Code sessions and OpenCode sessions",
      tooltip: "Import Claude Code sessions and OpenCode sessions",
      icon: Import,
      onClick: p.onOpenImportSessions,
      testId: "import-claude-sessions-open",
    },
    { key: "worktrees", label: "Worktrees", tooltip: "Worktrees", icon: FolderGit2, onClick: p.onOpenWorktrees },
    {
      key: "pipelines",
      label: "Pipelines",
      tooltip: "Pipelines",
      icon: Workflow,
      onClick: p.onOpenPipelines,
      testId: "pipelines-button",
      pressed: p.pipelinesActive,
    },
    { key: "settings", label: "Settings", tooltip: "Settings", icon: Settings, onClick: p.onOpenSettings },
  ];

  return (
    <header
      ref={headerRef}
      data-testid="app-bar"
      data-fit-step={step}
      className={cn(
        "electrobun-webkit-app-region-drag relative flex h-[40px] shrink-0 items-center justify-between gap-3 overflow-x-clip border-b border-border/60 pr-4",
        // The 80 px inset is for macOS's traffic lights. Windows' frameless
        // window has none, so the logo starts at the left edge.
        isMac ? "pl-[80px]" : "pl-3",
      )}
      onDoubleClick={(e) => {
        if (!isBarZoomDoubleClick(e.currentTarget, e.target)) return;
        toggleZoom();
      }}
    >
      <div className="flex min-w-0 items-center gap-3">
        <div className="flex shrink-0 items-center gap-2">
          <img src={iconUrl} alt="" className="block size-[28px] shrink-0 -translate-y-0.5 object-contain" />
          {!hides.wordmark && (
            <h1 className="font-geist text-base font-semibold leading-none tracking-tight">Agetor</h1>
          )}
        </div>
        <HarnessesButton
          button={model.button}
          hide={{ harnessText: hides.harnessText, until: hides.until }}
          open={panelOpen}
          panelId={panelId}
          buttonRef={setAnchorEl}
          now={now}
          onToggle={() => {
            // Opening shows "updated N ago" and "resets in" from `now`: read
            // the wall clock again, so a bar idle for minutes opens current.
            if (!panelOpen) bump();
            setPanelOpen((v) => !v);
          }}
        />
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {actions.map((a) => (
          <Tooltip key={a.key} label={a.tooltip} align="end">
            <Button
              variant={a.pressed ? "secondary" : "ghost"}
              size="icon"
              className={cn(ICON_BOX, "electrobun-webkit-app-region-no-drag")}
              onClick={a.onClick}
              aria-label={a.label}
              // A view switch, not a toggle (pressing it again stays on the
              // page), so the state is `aria-current`, not `aria-pressed`.
              aria-current={a.pressed ? "page" : undefined}
              data-testid={a.testId}
            >
              <a.icon className="size-4" aria-hidden="true" />
            </Button>
          </Tooltip>
        ))}
        {isWindows && (
          <div className="ml-1 flex items-center gap-0.5 border-l border-border/60 pl-1">
            <Button
              variant="ghost"
              size="icon"
              className={cn(ICON_BOX, "electrobun-webkit-app-region-no-drag")}
              aria-label="Minimize"
              onClick={() => void api.minimizeWindow().catch(() => {})}
            >
              <Minus className="size-4" aria-hidden="true" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className={cn(ICON_BOX, "electrobun-webkit-app-region-no-drag")}
              aria-label={maximized ? "Restore" : "Maximize"}
              onClick={toggleZoom}
            >
              {maximized
                ? <Copy className="size-3.5" aria-hidden="true" />
                : <Square className="size-3.5" aria-hidden="true" />}
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className={cn(ICON_BOX, "electrobun-webkit-app-region-no-drag hover:bg-danger hover:text-danger-foreground")}
              aria-label="Close"
              onClick={() => void api.closeWindow().catch(() => {})}
            >
              <X className="size-4" aria-hidden="true" />
            </Button>
          </div>
        )}
      </div>

      <HarnessesPanel
        open={panelOpen}
        anchor={anchor}
        panelId={panelId}
        model={model}
        now={now}
        onClose={closePanel}
        onRefreshUsage={p.onRefreshUsage}
        onOpenHarnessSettings={p.onOpenHarnessSettings}
        onOpenStackHistory={p.onOpenStackHistory}
        onOpenFailoverTask={p.onOpenFailoverTask}
      />

      {/* The measurement ghost: the whole bar at step 0, invisible and inert.
          Only `measure` variants and bare boxes: no testid, name, id or handler. */}
      <div
        ref={ghostRef}
        data-app-bar-ghost=""
        aria-hidden="true"
        // React 19 renders `inert` as the boolean attribute.
        {...{ inert: true }}
        className="pointer-events-none invisible absolute left-0 top-0 flex h-0 w-max items-center gap-3 overflow-hidden whitespace-nowrap"
      >
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <span className="block size-[28px] shrink-0" />
            <span data-fit-part="wordmark" className="font-geist text-base font-semibold leading-none tracking-tight">
              Agetor
            </span>
          </div>
          <HarnessesButton
            measure
            button={model.button}
            hide={{ harnessText: false, until: false }}
            open={false}
            panelId=""
            onToggle={() => {}}
            now={now}
          />
        </div>
        <div className="flex items-center gap-1">
          {actions.map((a) => (
            <span key={a.key} className={cn(ICON_BOX, "inline-flex items-center justify-center")}>
              <a.icon className="size-4" />
            </span>
          ))}
        </div>
      </div>
    </header>
  );
});
