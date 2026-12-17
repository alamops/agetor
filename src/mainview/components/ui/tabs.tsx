import * as React from "react";
import { Button } from "@/components/ui/button";
import { firstEnabled, lastEnabled, nextEnabled, prevEnabled } from "@/lib/listbox-nav";
import { cn } from "@/lib/utils";

export type TabsOrientation = "horizontal" | "vertical";

export interface TabItem<T extends string = string> {
  value: T;
  /** The tab's name; cut with an ellipsis when it does not fit. */
  label: React.ReactNode;
  /** Decorative, before the label. */
  icon?: React.ReactNode;
  /** A short count or state at the end of the tab. It is part of the tab's accessible name ("Servers, 3"). */
  badge?: React.ReactNode;
  /** Skipped by the arrow keys. Say why in the surrounding text: a disabled button shows no tooltip. */
  disabled?: boolean;
  testId?: string;
}

export interface TabsProps<T extends string = string> {
  /** Prefix of every tab and panel id; give the `TabPanel` the same one. Use `useId()`. */
  id: string;
  /** The selected tab. A value that is not in `items` selects nothing. */
  value: T;
  /** Called by a click and by the arrow keys (selection follows focus), never for the tab already selected. */
  onChange: (value: T) => void;
  items: readonly TabItem<T>[];
  /** Names the list for a screen reader. */
  "aria-label": string;
  /** `vertical` moves with Up and Down, `horizontal` (the default) with Left and Right. */
  orientation?: TabsOrientation;
  testId?: string;
  /** Layout of the list itself (width, padding, border). */
  className?: string;
}

/** The index an arrow, Home or End key moves to from `from`, or null for any other key and when there is nowhere to go. */
export function tabKeyTarget(
  key: string,
  orientation: TabsOrientation,
  items: readonly { disabled?: boolean }[],
  from: number,
): number | null {
  const [back, forward] = orientation === "vertical" ? ["ArrowUp", "ArrowDown"] : ["ArrowLeft", "ArrowRight"];
  const to =
    key === forward ? nextEnabled(items, from)
    : key === back ? prevEnabled(items, from)
    : key === "Home" ? firstEnabled(items)
    : key === "End" ? lastEnabled(items)
    : -1;
  return to === -1 ? null : to;
}

const tabId = (id: string, value: string): string => `${id}-tab-${value}`;
const panelId = (id: string, value: string): string => `${id}-panel-${value}`;

/**
 * A tab list: one tab stop, arrow keys to move (they wrap and skip disabled tabs), Home and End. The caller renders the
 * selected tab's content in a `TabPanel` with the same `id`.
 */
export function Tabs<T extends string>({
  id,
  value,
  onChange,
  items,
  orientation = "horizontal",
  testId,
  className,
  "aria-label": ariaLabel,
}: TabsProps<T>) {
  const refs = React.useRef<Array<HTMLButtonElement | null>>([]);
  const selectedIndex = items.findIndex((i) => i.value === value && !i.disabled);
  const tabbableIndex = selectedIndex >= 0 ? selectedIndex : firstEnabled(items);
  const vertical = orientation === "vertical";

  const select = (item: TabItem<T>) => {
    if (item.value !== value) onChange(item.value);
  };

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      aria-orientation={orientation}
      data-testid={testId}
      className={cn("flex gap-1", vertical ? "flex-col" : "flex-wrap", className)}
    >
      {items.map((item, i) => {
        const selected = i === selectedIndex;
        return (
          <Button
            key={item.value}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="tab"
            size="sm"
            variant={selected ? "secondary" : "ghost"}
            id={tabId(id, item.value)}
            aria-selected={selected}
            // Only the selected tab's panel is in the document, so only that tab may name one.
            aria-controls={selected ? panelId(id, item.value) : undefined}
            tabIndex={i === tabbableIndex ? 0 : -1}
            disabled={item.disabled}
            data-testid={item.testId}
            data-value={item.value}
            onClick={() => select(item)}
            onKeyDown={(e) => {
              if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
              const to = tabKeyTarget(e.key, orientation, items, i);
              if (to === null) return;
              e.preventDefault();
              refs.current[to]?.focus();
              select(items[to]!);
            }}
            className={cn("min-w-0 max-w-full shrink-0", vertical && "w-full justify-start")}
          >
            {item.icon ? <span aria-hidden className="shrink-0">{item.icon}</span> : null}
            <span className="min-w-0 truncate">{item.label}</span>
            {item.badge != null && item.badge !== false ? (
              <span className={cn("relative shrink-0 text-2xs font-normal text-muted-foreground", vertical && "ml-auto")}>
                {/* Keeps the name from running together ("Servers3"). */}
                <span className="sr-only">, </span>
                {item.badge}
              </span>
            ) : null}
          </Button>
        );
      })}
    </div>
  );
}

export interface TabPanelProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "id"> {
  /** The `id` of the `Tabs` this panel belongs to. */
  tabsId: string;
  /** The tab whose content this is: the selected one. */
  value: string;
}

/**
 * The content of the selected tab. Focusable itself, so a panel that only scrolls can be scrolled from the keyboard, and so a
 * `Dialog` whose last element is a panel without controls still finds where its Tab order ends.
 */
export function TabPanel({ tabsId, value, className, ...props }: TabPanelProps) {
  return (
    <div
      role="tabpanel"
      id={panelId(tabsId, value)}
      aria-labelledby={tabId(tabsId, value)}
      tabIndex={0}
      className={cn("focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring", className)}
      {...props}
    />
  );
}
