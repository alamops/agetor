import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ChevronDown, TerminalSquare } from "lucide-react";
import { useFontSize } from "@/components/font-size-provider";
import { TerminalView } from "@/components/kanban/TerminalView";
import { Button } from "@/components/ui/button";
import { ResizeHandle } from "@/components/ui/resize-handle";
import { Tooltip } from "@/components/ui/tooltip";
import { clampTerminalHeight, PROJECT_TERMINAL, readTerminalHeight, writeTerminalHeight } from "@/lib/panel-width";
import { cn } from "@/lib/utils";
import type { Crew } from "../../../shared/crew.ts";
import { crewFileScopes } from "../../../shared/crew-lead.ts";

/** The projects whose terminal is in view. Not saved: the shells end with the core too. */
const shown = new Set<string>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export interface ProjectTerminalState {
  open: boolean;
  /** An archived project has none. */
  offered: boolean;
  /** The person opened it just now. It is not so when it is there again after another screen. */
  asked: boolean;
  set: (open: boolean) => void;
}

export function useProjectTerminal({ id, archivedAt }: Crew): ProjectTerminalState {
  const offered = archivedAt === null;
  const open = useSyncExternalStore(subscribe, useCallback(() => shown.has(id), [id])) && offered;
  const [asked, setAsked] = useState(false);
  const set = useCallback((on: boolean) => {
    setAsked(on);
    if (on) shown.add(id);
    else shown.delete(id);
    for (const listener of listeners) listener();
  }, [id]);
  // Archiving closed its terminals.
  useEffect(() => {
    if (!offered) set(false);
  }, [offered, set]);
  return { open, offered, asked, set };
}

export function ProjectTerminalButton({ terminal: { open, offered, set }, className }: { terminal: ProjectTerminalState; className?: string }) {
  if (!offered) return null;
  return (
    <Tooltip align="end" label={open ? "Hide the terminal" : "Open a terminal"}>
      <Button size="icon" variant="ghost" aria-label="Terminal" aria-pressed={open} data-testid="project-terminal-toggle" className={cn(open && "bg-accent text-accent-foreground", className)} onClick={() => set(!open)}>
        <TerminalSquare className="size-4" />
      </Button>
    </Tooltip>
  );
}

function usePanelHeight() {
  const scale = useFontSize().percent / 100;
  const clamp = (height: number) => clampTerminalHeight(height, window.innerHeight, scale);
  // What the user chose: a smaller window lowers what is shown, never this.
  const chosen = useRef(0);
  const [height, setHeight] = useState(() => {
    chosen.current = readTerminalHeight();
    return clamp(chosen.current);
  });
  useEffect(() => {
    const fit = () => setHeight(clampTerminalHeight(chosen.current, window.innerHeight, scale));
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [scale]);
  // What the layout made of it: it can be lower, and the handle starts from what is on the screen.
  const ref = useRef<HTMLElement>(null);
  const [shownHeight, setShownHeight] = useState(height);
  useEffect(() => {
    const panel = ref.current!;
    const seen = new ResizeObserver(() => setShownHeight(panel.offsetHeight));
    seen.observe(panel);
    return () => seen.disconnect();
  }, []);
  const choose = (next: number) => {
    chosen.current = next;
    setHeight(clamp(next));
    writeTerminalHeight(next);
  };
  return {
    ref,
    height,
    handle: {
      value: shownHeight,
      measure: () => ref.current?.offsetHeight ?? shownHeight,
      min: PROJECT_TERMINAL.min,
      max: clamp(PROJECT_TERMINAL.max),
      onChange: setHeight,
      onCommit: choose,
      onReset: () => choose(PROJECT_TERMINAL.fallback),
    },
  };
}

/** The terminals in a project's folders, below its conversation or board and the browser
 *  (docs/architecture/crews.md#the-terminal). */
export function ProjectTerminal({ crew, terminal: { asked, set } }: { crew: Crew; terminal: ProjectTerminalState }) {
  const { ref, height, handle } = usePanelHeight();
  const folders = useMemo(() => crewFileScopes(crew.folders).map(({ name, dir }) => ({ value: dir, label: name })), [crew.folders]);
  const hide = useCallback(() => set(false), [set]);
  return (
    <section ref={ref} aria-label="Terminal" style={{ flexBasis: height, minHeight: PROJECT_TERMINAL.min }} className="relative isolate shrink grow-0 border-t border-border/60" data-testid="project-terminal">
      <TerminalView
        owner={{ kind: "crew", id: crew.id }}
        places={folders.length > 1 ? folders : undefined}
        opensAtOnce={asked}
        onEmptied={hide}
        actions={
          <Button size="icon" variant="ghost" aria-label="Hide the terminal" title="Hide the terminal. What runs in it goes on." className="size-6 shrink-0 text-muted-foreground" onClick={hide}>
            <ChevronDown className="size-4" />
          </Button>
        }
      />
      <ResizeHandle side="top" label="Resize the terminal" testId="project-terminal-resize" {...handle} />
    </section>
  );
}
