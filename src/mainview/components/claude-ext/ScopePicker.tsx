import { useId, type ReactNode } from "react";
import { Field, FieldDescription, Label } from "@/components/ui/field";
import { SegmentedControl } from "@/components/ui/segmented-control";
import type { ExtConfigScope } from "../../../shared/claude-ext.ts";

/** Every place a change can be stored, in the order they are offered. A worktree's own local file is not one. */
const SCOPES: readonly { value: ExtConfigScope; label: string; description: string }[] = [
  { value: "user", label: "All my projects", description: "Applies in every project you open with this account." },
  { value: "local", label: "Only me, this repository", description: "Kept on this computer. Applies in this repository only." },
  { value: "project", label: "Shared with the project", description: "Written to a file in this repository. Others get it once you commit it." },
];

const offeredScopes = (allowed: readonly ExtConfigScope[]) => SCOPES.filter((s) => s.value === "user" || allowed.includes(s.value));

/** The scope a form has to submit: what was picked while it is allowed, and "All my projects" otherwise. */
export function scopeChoice(picked: ExtConfigScope | null | undefined, allowed: readonly ExtConfigScope[]): ExtConfigScope {
  return offeredScopes(allowed).find((s) => s.value === picked)?.value ?? "user";
}

export interface ScopePickerProps {
  /** What the user picked; null before they did. Submit `scopeChoice(value, allowed)`, which is what is shown selected. */
  value: ExtConfigScope | null;
  onChange: (scope: ExtConfigScope) => void;
  /** The scopes the view model allows here. "All my projects" is always offered. */
  allowed: readonly ExtConfigScope[];
  /** The group's label (default "Where to keep it"). */
  label?: string;
  /** Replaces the sentence that explains the selected scope. */
  description?: ReactNode;
  disabled?: boolean;
  /** `data-testid` of the group; each choice gets `<testId>-<scope>`. */
  testId?: string;
  className?: string;
}

/** Where a server, plugin, rule, hook or skill is stored. */
export function ScopePicker({
  value,
  onChange,
  allowed,
  label = "Where to keep it",
  description,
  disabled,
  testId = "claude-ext-scope",
  className,
}: ScopePickerProps) {
  const labelId = `${useId()}-label`;
  const selected = scopeChoice(value, allowed);
  const offered = offeredScopes(allowed);
  return (
    <Field className={className}>
      {/* Names the group through `aria-labelledby`: a radiogroup is not something a label's `htmlFor` can point at. */}
      <Label id={labelId} className="block">{label}</Label>
      <SegmentedControl
        aria-labelledby={labelId}
        testId={testId}
        size="sm"
        value={selected}
        disabled={disabled}
        onChange={(next) => onChange(next as ExtConfigScope)}
        items={offered.map((s) => ({ value: s.value, label: s.label, title: `${s.label}. ${s.description}`, testId: `${testId}-${s.value}` }))}
      />
      <FieldDescription>{description ?? offered.find((s) => s.value === selected)?.description}</FieldDescription>
    </Field>
  );
}
