import { useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import { api } from "@/lib/api";
import { isClaudeExtBusy, isClaudeExtDeclined, runClaudeExtAction, useClaudeExt } from "@/lib/claude-ext-store";
import { allowedScopes } from "@/lib/claude-ext-view";
import type { ExtConfigScope, ExtContext, ExtScope, SkillScope } from "../../../shared/claude-ext.ts";
import {
  BUSY_BUTTON_CLASS,
  errorText,
  failureTitle,
  readErrorText,
  reportChange,
  revealPath,
  settingsFileOf,
  subjectText,
  toastFailure,
  useMountedRef,
  type ChangeSubject,
} from "./common.tsx";
import { ExtCodeField, ExtTextField } from "./fields.tsx";
import { ScopePicker, scopeChoice } from "./ScopePicker.tsx";

/* ── Shared by the Skills tab and its two forms ─────────────────────────── */

/** A skill is a folder: the account's or the repository's. Neither is "Only me, this repository". */
const SKILL_SCOPES: readonly ExtConfigScope[] = ["user", "project"];
export const allowedSkillScopes = (context: Pick<ExtContext, "scopes"> | null): ExtConfigScope[] => allowedScopes(context, SKILL_SCOPES);
export const skillScopeChoice = (picked: ExtConfigScope | null, allowed: readonly ExtConfigScope[]): SkillScope =>
  scopeChoice(picked, allowed) === "project" ? "project" : "user";

/** Above the buttons of a form that adds skills, while Claude works. */
export function TurnOpenNote({ context }: { context: Pick<ExtContext, "turnOpen"> | null }) {
  return context?.turnOpen ? (
    <p className="text-2xs text-muted-foreground" data-testid="claude-ext-skills-turn-open">
      Claude is working. It applies when this turn ends.
    </p>
  ) : null;
}

/**
 * Why a request failed. One that only `looked` changed nothing, so its title holds also when the answer was lost; for a change,
 * `subject` names what it was about when nobody knows whether it was made.
 */
export function SkillErrorNotice({ error, title, looked, subject, action, testId }: {
  error: unknown;
  title: string;
  looked?: boolean;
  subject?: ChangeSubject;
  action?: ReactNode;
  testId: string;
}) {
  const path = settingsFileOf(error);
  return (
    <Notice
      tone="danger"
      icon={<AlertTriangle className="size-3.5" />}
      data-testid={testId}
      action={
        action ??
        (path ? (
          <Button type="button" size="sm" variant="outline" onClick={() => void revealPath(path)}>
            Show file
          </Button>
        ) : undefined)
      }
    >
      <p className="font-medium">{looked ? title : failureTitle(title, error, subject)}</p>
      <p className="whitespace-pre-line break-words">{looked ? readErrorText(error) : errorText(error)}</p>
    </Notice>
  );
}

/* ── The form ───────────────────────────────────────────────────────────── */

export interface SkillDraft {
  name: string;
  description: string;
  body: string;
}

const DESCRIPTION_MAX_CHARS = 1_024;
/** Claude Code keeps these for itself, in any letter case, and never loads a skill of that name. */
const RESERVED_NAMES: ReadonlySet<string> = new Set(["synced", "anthropic-skills"]);

/** What the core would refuse and can be said beside the field. */
export function skillDraftErrors(draft: SkillDraft): { name?: string; description?: string } {
  const errors: { name?: string; description?: string } = {};
  const name = draft.name.trim();
  if (RESERVED_NAMES.has(name.toLowerCase())) {
    errors.name = "Claude Code keeps this name for itself and would never load a skill of that name. Choose another one.";
  } else if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) {
    errors.name = "Use a to z, 0 to 9 and -, at most 64 of them, and do not start with -.";
  }
  const description = draft.description.trim();
  if (description === "") errors.description = "Say what the skill is for: Claude decides by it when to use the skill.";
  else if (description.length > DESCRIPTION_MAX_CHARS) errors.description = `Use at most ${DESCRIPTION_MAX_CHARS} characters.`;
  return errors;
}

const CREATE_KEY = "skill-create";

export interface SkillCreateFormProps {
  scope: ExtScope;
  /** Null until the list was read: then only "All my projects" is offered. */
  context: ExtContext | null;
  /** Cancelled, or created. */
  onClose: () => void;
}

/** Writes a new skill: one folder with a SKILL.md. */
export function SkillCreateForm({ scope, context, onClose }: SkillCreateFormProps) {
  const [draft, setDraft] = useState<SkillDraft>({ name: "", description: "", body: "" });
  const [where, setWhere] = useState<ExtConfigScope | null>(null);
  const [tried, setTried] = useState(false);
  /** What the last try failed with, and the skill it was for. */
  const [failure, setFailure] = useState<{ error: unknown; subject: ChangeSubject } | null>(null);
  const mounted = useMountedRef();
  const headingId = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const descriptionRef = useRef<HTMLInputElement>(null);
  const busy = isClaudeExtBusy(useClaudeExt(), scope, CREATE_KEY);
  const allowed = allowedSkillScopes(context);
  const errors = tried ? skillDraftErrors(draft) : {};
  const edit = (patch: Partial<SkillDraft>) => setDraft((d) => ({ ...d, ...patch }));

  async function submit(e: FormEvent): Promise<void> {
    e.preventDefault();
    if (busy) return;
    setTried(true);
    const wrong = skillDraftErrors(draft);
    if (wrong.name || wrong.description) {
      (wrong.name ? nameRef : descriptionRef).current?.focus();
      return;
    }
    setFailure(null);
    const body = { name: draft.name.trim(), description: draft.description.trim(), body: draft.body, scope: skillScopeChoice(where, allowed) };
    const subject = { what: `The skill ${subjectText(body.name)}`, done: "created" };
    try {
      const made = await runClaudeExtAction({ scope, key: CREATE_KEY, run: () => api.createClaudeExtSkill(scope, body) });
      reportChange(`Created the skill ${subjectText(made.name)}`, made, { action: { label: "Open", onClick: () => void revealPath(made.path) } });
      if (mounted.current) onClose();
    } catch (err) {
      // "Cancel" to what the stack's other accounts would lose: nothing was written, as the user chose.
      if (isClaudeExtDeclined(err)) return;
      if (mounted.current) setFailure({ error: err, subject });
      else toastFailure(`Couldn't create the skill ${subjectText(body.name)}`, err, undefined, subject);
    }
  }

  return (
    <form onSubmit={(e) => void submit(e)} aria-labelledby={headingId} noValidate className="space-y-4" data-testid="claude-ext-skills-create-form">
      <h3 id={headingId} className="text-sm font-medium">New skill</h3>
      <ExtTextField
        ref={nameRef}
        label="Name"
        required
        autoFocus
        mono
        value={draft.name}
        onChange={(name) => edit({ name })}
        placeholder="release-notes"
        description="You call the skill by typing / and this name."
        error={errors.name}
        testId="claude-ext-skills-create-name"
      />
      <ExtTextField
        ref={descriptionRef}
        label="What it is for"
        required
        value={draft.description}
        onChange={(description) => edit({ description })}
        placeholder="Writes release notes from the commits since the last tag"
        description="Claude reads this in every conversation to decide when to use the skill."
        error={errors.description}
        testId="claude-ext-skills-create-description"
      />
      <ExtCodeField
        label="Instructions"
        rows={10}
        value={draft.body}
        onChange={(body) => edit({ body })}
        description="Markdown. Claude reads it when it uses the skill."
        testId="claude-ext-skills-create-body"
      />
      <ScopePicker value={where} onChange={setWhere} allowed={allowed} testId="claude-ext-skills-create-scope" />
      {failure !== null ? (
        <SkillErrorNotice error={failure.error} title="The skill was not created" subject={failure.subject} testId="claude-ext-skills-create-error" />
      ) : null}
      <TurnOpenNote context={context} />
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" size="sm" variant="outline" onClick={onClose} data-testid="claude-ext-skills-create-cancel">
          {/* Leaving does not take back what was sent. */}
          {busy ? "Close" : "Cancel"}
        </Button>
        <Button type="submit" size="sm" aria-disabled={busy || undefined} className={BUSY_BUTTON_CLASS} data-testid="claude-ext-skills-create-submit">
          {busy ? "Creating…" : "Create skill"}
        </Button>
      </div>
    </form>
  );
}
