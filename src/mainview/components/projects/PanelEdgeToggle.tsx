import { ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";

/** The round button on a side panel's inner edge that folds it to a rail. It
 *  overhangs the middle by half, like the New task panel's. */
export function PanelEdgeToggle({ side, collapsed, name, onToggle }: {
  side: "left" | "right";
  collapsed: boolean;
  /** "projects panel", in the button's label. */
  name: string;
  onToggle: () => void;
}) {
  const label = `${collapsed ? "Expand" : "Collapse"} ${name}`;
  const Icon = collapsed === (side === "left") ? ChevronRight : ChevronLeft;
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={!collapsed}
      aria-label={label}
      title={label}
      className={cn(
        "absolute top-3 z-20 flex size-5 items-center justify-center rounded-full border border-border/60 bg-card text-muted-foreground shadow-sm transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        side === "left" ? "-right-2.5" : "-left-2.5",
      )}
    >
      <Icon className="size-3.5" aria-hidden />
    </button>
  );
}
