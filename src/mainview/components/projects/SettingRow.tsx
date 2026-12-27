import { useState } from "react";
import { fieldDescriptionId } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { isImeKey } from "@/lib/ime-key";
import { cn } from "@/lib/utils";

/** The box around the rows of one group of settings. */
export function SettingsCard({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className="divide-y divide-border/60 rounded-lg border border-border/60 bg-card" {...props}>{children}</div>;
}

interface RowProps {
  label: string;
  /** The control the label belongs to. Without it the label is plain text, for a control that names `labelId`. */
  controlId?: string;
  labelId?: string;
  what: React.ReactNode;
  whatTestId?: string;
  wrong?: boolean;
  children: React.ReactNode;
}

/** One setting: what it is on the left and its control on the right, or below where there is no room for both. */
export function SettingRow({ label, controlId, labelId, what, whatTestId, wrong = false, children }: RowProps) {
  const Label = controlId ? "label" : "p";
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 px-4 py-2.5">
      <div className="min-w-0 flex-1 basis-52">
        <Label id={labelId} htmlFor={controlId} className="block text-sm font-medium">{label}</Label>
        <p id={controlId && fieldDescriptionId(controlId)} data-testid={whatTestId} className={cn("mt-0.5 text-xs", wrong ? "text-danger" : "text-muted-foreground")}>{what}</p>
      </div>
      {children}
    </div>
  );
}

interface LimitProps {
  id: string;
  label: string;
  what: string;
  unit?: string;
  max: number;
  value: number | null;
  onSave: (limit: number | null) => void;
}

/** A number, or nothing for no limit. Saved when the field is left. */
export function LimitRow({ id, label, what, unit, max, value, onSave }: LimitProps) {
  /** What is being typed; null shows what is saved, whoever saved it. */
  const [typed, setTyped] = useState<string | null>(null);
  const draft = typed ?? (value === null ? "" : String(value));
  const parsed = draft.trim() === "" ? null : Number(draft);
  const valid = parsed === null || (Number.isInteger(parsed) && parsed >= 1 && parsed <= max);
  return (
    <SettingRow label={label} controlId={id} what={valid ? what : `A whole number from 1 to ${max}, or empty for no limit.`} wrong={!valid}>
      <div className="relative w-24 shrink-0">
        <Input
          id={id}
          data-testid={id}
          inputMode="numeric"
          className={cn("h-8 text-xs tabular-nums", unit && draft && "pr-7")}
          value={draft}
          placeholder="No limit"
          aria-invalid={!valid}
          aria-describedby={fieldDescriptionId(id)}
          onChange={(e) => setTyped(e.target.value)}
          onBlur={() => {
            if (!valid) return;
            if (parsed !== value) onSave(parsed);
            setTyped(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !isImeKey(e)) e.currentTarget.blur();
          }}
        />
        {unit && draft && <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-xs text-muted-foreground">{unit}</span>}
      </div>
    </SettingRow>
  );
}
