import * as React from "react";
import { Field, FieldDescription, FieldLabel, fieldDescriptionId } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { IDENTIFIER_INPUT_PROPS } from "@/lib/identifier-input";
import { cn } from "@/lib/utils";

/*
 * The text fields of the extensions manager, and the only place in `claude-ext/` that renders a raw `Input` or `Textarea`
 * (`dictation-fields.test.ts` checks it). They hold configuration values (names, addresses, commands, JSON, keys), so nothing
 * here corrects, capitalizes, autofills or takes dictation.
 */

/** What every manager field takes. */
export interface ExtFieldProps {
  /** The label, and so the control's accessible name. */
  label: string;
  value: string;
  /** Called with the new text, not with the event. */
  onChange: (value: string) => void;
  /** The control's id; generated when left out. */
  id?: string;
  /** `data-testid` on the control. */
  testId?: string;
  /** Help under the control. */
  description?: React.ReactNode;
  /** What is wrong with the value: shown in the danger tone, announced, and marks the control invalid. */
  error?: string | null;
  placeholder?: string;
  /** Adds "(required)" after the label. The caller still checks the value before it submits. */
  required?: boolean;
  /** Its text is being sent: it cannot be changed, and keeps the focus, which a disabled field would lose. */
  locked?: boolean;
  autoFocus?: boolean;
  /** Keeps the label for screen readers only: rows of a list whose heading already names the column, and search boxes. */
  hideLabel?: boolean;
  onKeyDown?: React.KeyboardEventHandler<HTMLInputElement | HTMLTextAreaElement>;
  /** Layout of the whole field (`flex-1`, a width, a grid span). */
  className?: string;
}

export interface ExtTextFieldProps extends ExtFieldProps {
  /** No number input: what is no number reads as empty there, and would be dropped without a word. `search` gets the system's clear button. */
  type?: "text" | "search";
  /** A fixed-width font: commands, addresses, rules. */
  mono?: boolean;
}

export interface ExtCodeFieldProps extends ExtFieldProps {
  /** Visible lines before the user resizes it (default 5). */
  rows?: number;
}

export interface ExtSecretFieldProps extends ExtFieldProps {
  /** A value is already saved and cannot be shown: the empty field says that leaving it empty keeps it, and `required` has no effect. */
  saved?: boolean;
}

/** The label, help and error around a control, and the attributes that tie the control to them. */
function useExtField({ id, label, description, error, required, hideLabel, className }: ExtFieldProps) {
  const generated = React.useId();
  const controlId = id ?? `ext-field-${generated}`;
  const errorId = `${controlId}-error`;
  const hasDescription = description != null && description !== false && description !== "";
  const describedBy = [hasDescription && fieldDescriptionId(controlId), error && errorId].filter(Boolean).join(" ");
  return {
    control: {
      id: controlId,
      "aria-describedby": describedBy || undefined,
      "aria-invalid": error ? true : undefined,
      "aria-required": required || undefined,
    },
    wrap: (control: React.ReactNode) => (
      <Field controlId={controlId} className={cn("min-w-0", className)}>
        {/* A hidden label still counts as a sibling for `space-y`, so the gap under it goes with it. */}
        <div className={cn("relative", !hideLabel && "space-y-1.5")}>
          <FieldLabel htmlFor={controlId} className={cn("block break-words", hideLabel && "sr-only")}>
            {label}
            {required ? <span className="font-normal"> (required)</span> : null}
          </FieldLabel>
          {control}
        </div>
        {hasDescription ? <FieldDescription className="break-words">{description}</FieldDescription> : null}
        {error ? (
          <p id={errorId} role="alert" className="break-words text-2xs text-danger">
            {error}
          </p>
        ) : null}
      </Field>
    ),
  };
}

/** One line of text: a name, an address, a command, a number, or a search. The ref is the `<input>`. */
export const ExtTextField = React.forwardRef<HTMLInputElement, ExtTextFieldProps>((props, ref) => {
  const { value, onChange, testId, placeholder, locked, autoFocus, onKeyDown, type = "text", mono } = props;
  const { control, wrap } = useExtField(props);
  return wrap(
    <Input
      {...IDENTIFIER_INPUT_PROPS}
      {...control}
      ref={ref}
      type={type}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={onKeyDown}
      placeholder={placeholder}
      readOnly={locked}
      autoFocus={autoFocus}
      data-testid={testId}
      className={cn(mono && "font-mono", props.error && "border-danger")}
    />,
  );
});
ExtTextField.displayName = "ExtTextField";

/** Several lines in a fixed-width font: JSON, a hook's command, `NAME=value` lines. The ref is the `<textarea>`. */
export const ExtCodeField = React.forwardRef<HTMLTextAreaElement, ExtCodeFieldProps>((props, ref) => {
  const { value, onChange, testId, placeholder, locked, autoFocus, onKeyDown, rows = 5 } = props;
  const { control, wrap } = useExtField(props);
  return wrap(
    <Textarea
      {...IDENTIFIER_INPUT_PROPS}
      {...control}
      ref={ref}
      rows={rows}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={onKeyDown}
      placeholder={placeholder}
      readOnly={locked}
      autoFocus={autoFocus}
      data-testid={testId}
      className={cn("min-h-0 resize-y font-mono text-xs", props.error && "border-danger")}
    />,
  );
});
ExtCodeField.displayName = "ExtCodeField";

/** One line that is never shown: a token, a client secret, a sensitive plugin option. The ref is the `<input>`. */
export const ExtSecretField = React.forwardRef<HTMLInputElement, ExtSecretFieldProps>((props, ref) => {
  const { value, onChange, testId, placeholder, locked, autoFocus, onKeyDown, saved } = props;
  // A saved value already satisfies `required`: the field may stay empty, so it must not say otherwise.
  const { control, wrap } = useExtField({ ...props, required: props.required && !saved });
  return wrap(
    <Input
      {...IDENTIFIER_INPUT_PROPS}
      {...control}
      ref={ref}
      type="password"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={onKeyDown}
      placeholder={saved ? "Saved. Leave empty to keep it." : placeholder}
      readOnly={locked}
      autoFocus={autoFocus}
      data-testid={testId}
      className={cn(props.error && "border-danger")}
    />,
  );
});
ExtSecretField.displayName = "ExtSecretField";
