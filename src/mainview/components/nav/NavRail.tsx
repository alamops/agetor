import { House, ListTodo, MessageSquare, SquareKanban, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import type { NavTab } from "@/lib/nav-tab";

const ITEMS: { tab: NavTab; label: string; icon: LucideIcon }[] = [
  { tab: "home", label: "Home", icon: House },
  { tab: "chat", label: "Chat", icon: MessageSquare },
  { tab: "tasks", label: "Tasks", icon: ListTodo },
  { tab: "kanban", label: "Kanban", icon: SquareKanban },
];

/**
 * The left navigation (docs/architecture/home-page.md): Home, Chat, Tasks
 * and Kanban. `active` is null while another page (Pipelines) is showing, so no
 * tab claims it. Sits under the app bar, so the traffic-light inset stays the
 * bar's concern.
 */
export function NavRail({ active, onSelect }: { active: NavTab | null; onSelect: (tab: NavTab) => void }) {
  return (
    <nav
      aria-label="Main"
      data-testid="nav-rail"
      className="flex w-16 shrink-0 flex-col items-center gap-1 border-r border-border/60 bg-background py-2"
    >
      {ITEMS.map(({ tab, label, icon: Icon }) => {
        const current = active === tab;
        return (
          <button
            key={tab}
            type="button"
            data-testid={`nav-${tab}`}
            aria-current={current ? "page" : undefined}
            onClick={() => onSelect(tab)}
            className={cn(
              "flex w-14 flex-col items-center gap-1 rounded-md px-1 py-2 text-2xs font-medium transition-colors",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              current
                ? "bg-accent text-accent-foreground"
                : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
            )}
          >
            <Icon className="size-5" aria-hidden />
            <span>{label}</span>
          </button>
        );
      })}
    </nav>
  );
}
