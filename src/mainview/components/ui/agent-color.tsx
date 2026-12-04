import { Check } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  AGENT_COLOR_LABELS,
  AGENT_COLORS,
  agentColorCss,
  agentColorOf,
  derivedAgentColor,
  isAgentColor,
} from "../../../shared/agent-color.ts";

/**
 * An agent's colour dot (src/shared/agent-color.ts). `profile` is anything
 * with an id and an optional colour (a live profile or a task's snapshot);
 * with none, `fallbackId` (a harness id, say) picks a derived colour.
 */
export function AgentColorDot({
  profile,
  fallbackId,
  size = 8,
  className,
}: {
  profile?: { id: string; color?: string | null } | null;
  fallbackId?: string;
  size?: number;
  className?: string;
}) {
  const color = profile ? agentColorOf(profile) : derivedAgentColor(fallbackId ?? "");
  // An svg, like the harness icon beside it: the task card's layout contract
  // lets only icons hold a fixed width (docs/architecture/task-card.md).
  return (
    <svg
      aria-hidden
      data-agent-color={color}
      width={size}
      height={size}
      viewBox="0 0 10 10"
      className={cn("shrink-0", className)}
    >
      <circle cx="5" cy="5" r="5" style={{ fill: agentColorCss(color) }} />
    </svg>
  );
}

/**
 * Swatch picker for an agent's colour: twelve palette entries plus "Auto"
 * (null), which shows the colour the id would derive (`derivedFor`).
 */
export function AgentColorPicker({
  value,
  onChange,
  derivedFor,
  disabled,
}: {
  value: string | null;
  onChange: (color: string | null) => void;
  derivedFor: string;
  disabled?: boolean;
}) {
  const auto = derivedAgentColor(derivedFor);
  const selected = isAgentColor(value) ? value : null;
  return (
    <div role="radiogroup" aria-label="Agent colour" data-testid="agent-color-picker" className="flex flex-wrap items-center gap-1.5">
      <button
        type="button"
        role="radio"
        aria-checked={selected === null}
        disabled={disabled}
        onClick={() => onChange(null)}
        title={`Auto (${AGENT_COLOR_LABELS[auto]})`}
        className={cn(
          "flex h-7 items-center gap-1.5 rounded-full border px-2 text-xs transition-colors",
          selected === null ? "border-foreground text-foreground" : "border-border text-muted-foreground hover:text-foreground",
        )}
      >
        <span className="inline-block size-3 rounded-full" style={{ backgroundColor: agentColorCss(auto) }} />
        Auto
      </button>
      {AGENT_COLORS.map((c) => (
        <button
          key={c}
          type="button"
          role="radio"
          aria-checked={selected === c}
          aria-label={AGENT_COLOR_LABELS[c]}
          title={AGENT_COLOR_LABELS[c]}
          data-color={c}
          disabled={disabled}
          onClick={() => onChange(c)}
          className={cn(
            "flex size-7 items-center justify-center rounded-full border-2 transition-transform focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            selected === c ? "scale-110 border-foreground" : "border-transparent hover:scale-105",
          )}
          style={{ backgroundColor: agentColorCss(c) }}
        >
          {selected === c && <Check className="size-3.5 text-white drop-shadow" aria-hidden />}
        </button>
      ))}
    </div>
  );
}
