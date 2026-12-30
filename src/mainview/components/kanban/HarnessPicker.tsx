import { useMemo } from "react";
import { Picker, type PickerItem } from "@/components/ui/picker";
import { cn } from "@/lib/utils";
import { harnessTooltip } from "@/lib/launch-copy";
import type { StatusTone } from "@/lib/launch-state";
import type { AgentStatus, Harness, HarnessStack } from "../../../shared/types.ts";
import { AgentIcon } from "./AgentIcon";
import { stackPositionFor, type StackPickerOption } from "@/lib/stack-badge";
import { StackPositionChip } from "./StackBadge";

const TONE_CLASS: Record<StatusTone, string> = {
  ok: "bg-success-solid",
  warn: "bg-warning-solid",
  error: "bg-danger-solid",
  unknown: "bg-muted-foreground/40",
};

const TONE_LABEL: Record<StatusTone, string> = {
  ok: "Available",
  warn: "Not logged in",
  error: "Unavailable",
  unknown: "Checking status…",
};

/** The three-state (plus "checking") dot of a harness row. */
export function StatusDot({ tone, className }: { tone: StatusTone; className?: string }) {
  return (
    <span
      role="img"
      aria-label={TONE_LABEL[tone]}
      title={TONE_LABEL[tone]}
      data-testid="launch-harness-status"
      data-tone={tone}
      className={cn("inline-block size-2 shrink-0 rounded-full", TONE_CLASS[tone], className)}
    />
  );
}

/**
 * The harness picker: a searchable listbox of every enabled harness, one row per
 * harness with its icon, FULL label, account position chip, status dot and the
 * account email on a second line. The row's tooltip is `harnessTooltip` (email,
 * today's tokens, reason, auth help, path, version). Replaces the 2-column
 * button grid whose labels truncated.
 */
export function HarnessPicker({
  value,
  onChange,
  harnesses,
  agents,
  stacks,
  disabled,
  id,
  labelId,
  "aria-describedby": describedBy,
  statusTone,
  testId = "launch-harness-picker",
  className,
  triggerClassName,
  triggerLabelClassName,
  popoverMinWidth,
  options,
}: {
  value: string;
  onChange: (harnessId: string) => void;
  harnesses: Harness[];
  agents: AgentStatus[];
  stacks: HarnessStack[];
  disabled?: boolean;
  id?: string;
  labelId?: string;
  "aria-describedby"?: string;
  statusTone: (harnessId: string) => StatusTone;
  testId?: string;
  className?: string;
  triggerClassName?: string;
  /** On the name in the trigger, for a place that may have room for the icon alone. The position in a stack stays. */
  triggerLabelClassName?: string;
  popoverMinWidth?: number;
  /** Only these accounts, in this order and with this text, which already names
   *  the position (a stacked task's `stackPickerOptions`). */
  options?: readonly StackPickerOption[] | null;
}) {
  const byId = useMemo(() => new Map(harnesses.map((h) => [h.id, h])), [harnesses]);
  const items = useMemo<PickerItem[]>(
    () =>
      (options ?? harnesses).map(({ id: harnessId, label }) => {
        const status = agents.find((s) => s.harnessId === harnessId);
        return {
          value: harnessId,
          label,
          title: harnessTooltip(status, harnessId),
          searchText: `${harnessId} ${status?.account?.email ?? ""}`,
        };
      }),
    [options, harnesses, agents],
  );

  const row = (harnessId: string, withEmail: boolean, labelClassName?: string) => {
    const h = byId.get(harnessId);
    const own = options?.find((o) => o.id === harnessId)?.label;
    if (!h) return <span className="truncate">{own ?? harnessId}</span>;
    const email = agents.find((s) => s.harnessId === h.id)?.account?.email;
    const stacked = own === undefined && stackPositionFor(stacks, h.id) !== null;
    return (
      <span className="flex min-w-0 items-center gap-2">
        <AgentIcon kind={h.kind} className="shrink-0" />
        <span className={cn("min-w-0 flex-1", !stacked && labelClassName)}>
          <span className="flex min-w-0 items-center gap-1.5">
            <span className={cn("truncate", stacked && labelClassName)}>{own ?? h.label}</span>
            {stacked && <StackPositionChip stacks={stacks} harnessId={h.id} />}
          </span>
          {withEmail && email ? <span className="block truncate text-2xs text-muted-foreground">{email}</span> : null}
        </span>
        <StatusDot tone={statusTone(h.id)} />
      </span>
    );
  };

  return (
    <Picker
      testId={testId}
      className={className}
      triggerClassName={triggerClassName}
      popoverMinWidth={popoverMinWidth}
      id={id}
      aria-describedby={describedBy}
      aria-label="Harness"
      labelId={labelId}
      value={value}
      onChange={onChange}
      items={items}
      searchable={items.length > 6}
      disabled={disabled}
      title={harnessTooltip(agents.find((s) => s.harnessId === value), value)}
      renderValue={(item) => (item ? row(item.value, false, triggerLabelClassName) : <span className="truncate">{value}</span>)}
      renderItem={(item) => row(item.value, true)}
    />
  );
}
