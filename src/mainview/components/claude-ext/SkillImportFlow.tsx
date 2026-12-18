import { useEffect, useId, useRef, useState, useSyncExternalStore, type FormEvent, type RefObject } from "react";
import { AlertTriangle, FolderOpen, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { Field, FieldLabel, Label } from "@/components/ui/field";
import { Notice } from "@/components/ui/notice";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { api, ClaudeExtApiError } from "@/lib/api";
import {
  claudeExtJobOf,
  claudeExtScopeKey,
  dismissClaudeExtJob,
  getClaudeExtState,
  isClaudeExtBusy,
  isClaudeExtDeclined,
  runClaudeExtAction,
  selectClaudeExtTab,
  useClaudeExt,
} from "@/lib/claude-ext-store";
import { EXT_TONE_CLASS } from "@/lib/claude-ext-view";
import { formatBytes } from "@/lib/retention-prefs";
import { cn } from "@/lib/utils";
import type {
  ExtConfigScope,
  ExtContext,
  ExtScope,
  SkillImportCandidate,
  SkillImportFile,
  SkillImportPreview,
  SkillImportPreviewRequest,
  SkillScope,
} from "../../../shared/claude-ext.ts";
import { escapeControlChars, escapeFreeText } from "../../../shared/terminal-text.ts";
import { BUSY_BUTTON_CLASS, changeToast, ExactText, errorText, subjectText, toastFailure, useMountedRef, type ChangeSubject } from "./common.tsx";
import { ExtTextField } from "./fields.tsx";
import { ScopePicker } from "./ScopePicker.tsx";
import { allowedSkillScopes, SkillErrorNotice, skillScopeChoice, TurnOpenNote } from "./SkillCreateForm.tsx";

const PREVIEW_KEY = "skill-import-preview";
const IMPORT_KEY = "skill-import";

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;
const listed = (list: readonly string[]): string => (list.length > 3 ? `${list.slice(0, 3).join(", ")} and ${list.length - 3} more` : list.join(", "));

/* ── State ──────────────────────────────────────────────────────────────── */

/**
 * The last look at an import of each scope, and how it ended. It lives here, not in the form, so an answer that comes while the
 * form is closed (another tab, the window closed) is there when it opens again. Only the newest look of a scope writes it.
 */
interface Look {
  seq: number;
  /** Where the files are read from: a flow opened again shows it in its form. */
  request: SkillImportPreviewRequest;
  preview: SkillImportPreview | null;
  error: unknown;
  /** The core dropped it for a newer look of the same scope (the command line, another window). */
  replaced: boolean;
}

const looks = new Map<string, Look>();
const lookListeners = new Set<() => void>();
let lookSeq = 0;

function putLook(key: string, look: Look | null): void {
  if (look) looks.set(key, look);
  else if (!looks.delete(key)) return;
  for (const fn of [...lookListeners]) fn();
}

function subscribeLooks(fn: () => void): () => void {
  lookListeners.add(fn);
  return () => {
    lookListeners.delete(fn);
  };
}

function useLook(scope: ExtScope): Look | null {
  const key = claudeExtScopeKey(scope);
  const get = (): Look | null => looks.get(key) ?? null;
  return useSyncExternalStore(subscribeLooks, get, get);
}

/** Test-only: production code must never call this. The module is one per process, so a test clears it before it starts. */
export const __skillImportsForTest = {
  reset(): void {
    looks.clear();
    for (const fn of [...lookListeners]) fn();
  },
};

/** The preview of a look, unless the core dropped it before `since`. */
const shownPreview = (look: Look | null, since: number): SkillImportPreview | null =>
  look?.preview && look.preview.expiresAt > since ? look.preview : null;

/** An import begun earlier on this scope, for the tab's Import button. */
export function useSkillImportProgress(scope: ExtScope): "reading" | "ready" | null {
  const look = useLook(scope);
  const state = useClaudeExt();
  if (isClaudeExtBusy(state, scope, PREVIEW_KEY)) return "reading";
  return shownPreview(look, Date.now()) ? "ready" : null;
}

/** The request a preview was made by: its `source` is an absolute folder or a Git address. */
export function previewRequest(source: string): SkillImportPreviewRequest {
  return /^(?:\/|\\\\|[A-Za-z]:[\\/])/.test(source) ? { path: source } : { git: source };
}

export interface SkillImport {
  /** The files are being copied and listed. */
  reading: boolean;
  /** What was found; null before. */
  preview: SkillImportPreview | null;
  /** The last look was dropped by the core for a newer one. */
  replaced: boolean;
  importing: boolean;
  /** Of the last preview, or of the last import while `preview` is shown. */
  error: unknown;
  /** What the last import that failed was for, for when nobody knows whether it was made. */
  subject: ChangeSubject | null;
  /** The source of the look that is kept; null when none is. */
  request: SkillImportPreviewRequest | null;
  look(request: SkillImportPreviewRequest): Promise<void>;
  /** Back to choosing a source. */
  discard(): void;
  /** `names`: the skills of the preview that were chosen. */
  install(to: SkillScope, names: readonly string[]): Promise<void>;
}

/**
 * Preview, then import. A look and its answer outlive the form: one that ends while another tab is open, or the window is closed,
 * is shown when the user comes back.
 */
export function useSkillImport(scope: ExtScope, onDone: () => void): SkillImport {
  const state = useClaudeExt();
  const mounted = useMountedRef();
  const key = claudeExtScopeKey(scope);
  const look = useLook(scope);
  const [failure, setFailure] = useState<{ error: unknown; subject: ChangeSubject } | null>(null);
  // Compared once: a preview that expires under the user's eyes stays, and the core says so when it is imported.
  const [openedAt] = useState(Date.now);
  const preview = shownPreview(look, openedAt);

  const dismissJob = (): void => {
    // The state of now: this can run long after the render it belongs to.
    const ended = claudeExtJobOf(getClaudeExtState(), scope, PREVIEW_KEY);
    if (ended) dismissClaudeExtJob(ended.id);
  };

  const discard = (): void => {
    putLook(key, null);
    setFailure(null);
    dismissJob();
  };

  return {
    reading: isClaudeExtBusy(state, scope, PREVIEW_KEY),
    preview,
    replaced: look?.replaced ?? false,
    importing: isClaudeExtBusy(state, scope, IMPORT_KEY),
    error: failure?.error ?? look?.error ?? null,
    subject: failure?.subject ?? null,
    request: look?.request ?? null,
    discard,

    async look(request) {
      discard();
      const seq = ++lookSeq;
      putLook(key, { seq, request, preview: null, error: null, replaced: false });
      let ended: Omit<Look, "seq" | "request">;
      try {
        // The lane's signal ends the request of a look it gave up.
        const found = await runClaudeExtAction({ scope, key: PREVIEW_KEY, readOnly: true, run: (signal) => api.previewClaudeExtSkillImport(scope, request, { signal }) });
        ended = { preview: found, error: null, replaced: false };
      } catch (e) {
        const replaced = e instanceof ClaudeExtApiError && e.code === "ext-changed";
        ended = { preview: null, error: replaced ? null : e, replaced };
      }
      // A newer look, or "Choose something else" meanwhile: this one is not what the user waits for.
      if (looks.get(key)?.seq !== seq) return;
      putLook(key, { seq, request, ...ended });
      // Its answer is kept here; the store need not keep it as well.
      dismissJob();
    },

    async install(to, names) {
      if (!preview) return;
      setFailure(null);
      const subject = { what: `The import of ${subjectText(listed(names))}`, done: "made" };
      try {
        const made = await runClaudeExtAction({
          scope,
          key: IMPORT_KEY,
          run: () => api.importClaudeExtSkills(scope, { previewId: preview.previewId, scope: to, names: [...names] }),
        });
        if (looks.get(key)?.preview === preview) putLook(key, null);
        const { kind, ...told } = changeToast(made);
        toast[kind](`Imported ${listed(made.names)}`, told);
        if (mounted.current) onDone();
      } catch (e) {
        // "Cancel" to what the stack's other accounts would lose: nothing was written, as the user chose.
        if (isClaudeExtDeclined(e)) return;
        if (mounted.current) setFailure({ error: e, subject });
        else toastFailure("The import was not made", e, undefined, subject);
      }
    },
  };
}

/* ── Choosing a source ──────────────────────────────────────────────────── */

type SourceKind = "folder" | "git";

interface SourceFormProps {
  reading: boolean;
  error: unknown;
  /** The last look was dropped for a newer one. */
  replaced: boolean;
  onLook: (request: SkillImportPreviewRequest) => void;
  onCancel: () => void;
  source: { kind: SourceKind; folder: string; git: string };
  onSource: (patch: Partial<SourceFormProps["source"]>) => void;
}

function SkillSourceForm({ reading, error, replaced, onLook, onCancel, source, onSource }: SourceFormProps) {
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  // What was focused before is gone with the list or the files.
  useEffect(() => headingRef.current?.focus(), []);
  const kindLabelId = useId();
  const [missing, setMissing] = useState(false);
  const [picking, setPicking] = useState(false);
  const [pickError, setPickError] = useState<string | null>(null);
  const { kind, folder, git } = source;
  const text = (kind === "folder" ? folder : git).trim();
  const change = (patch: Partial<SourceFormProps["source"]>) => {
    setMissing(false);
    setPickError(null);
    onSource(patch);
  };

  async function pick(): Promise<void> {
    if (picking) return;
    setPickError(null);
    setPicking(true);
    try {
      const [picked] = await api.pickRefs("folder", folder.trim() || undefined);
      if (picked) change({ folder: picked.path });
    } catch (e) {
      setPickError(`Couldn't open the folder picker: ${errorText(e)}`);
    } finally {
      setPicking(false);
    }
  }

  const submit = (e: FormEvent): void => {
    e.preventDefault();
    if (reading) return;
    if (text === "") return setMissing(true);
    onLook(kind === "folder" ? { path: text } : { git: text });
  };

  return (
    <form onSubmit={submit} aria-labelledby={headingId} noValidate className="space-y-4" data-testid="claude-ext-skills-import-form">
      <div className="space-y-1">
        <h3 id={headingId} ref={headingRef} tabIndex={-1} className="text-sm font-medium focus-visible:outline-none">Import skills</h3>
        <p className="text-xs text-muted-foreground">You see every file before anything is added.</p>
      </div>
      <Field>
        <Label id={kindLabelId} className="block">Where the skill is now</Label>
        <SegmentedControl
          aria-labelledby={kindLabelId}
          size="sm"
          testId="claude-ext-skills-import-kind"
          value={kind}
          disabled={reading}
          onChange={(next) => change({ kind: next as SourceKind })}
          items={[
            { value: "folder", label: "A folder on this computer", testId: "claude-ext-skills-import-kind-folder" },
            { value: "git", label: "A Git address", testId: "claude-ext-skills-import-kind-git" },
          ]}
        />
      </Field>
      {kind === "folder" ? (
        <div className="space-y-2">
          <ExtTextField
            key="folder"
            label="Folder"
            mono
            value={folder}
            onChange={(next) => change({ folder: next })}
            locked={reading}
            placeholder="/Users/me/skills/release-notes"
            description="The folder of one skill (with its SKILL.md), or one that holds several."
            error={missing ? "Choose a folder, or type its full path." : pickError}
            testId="claude-ext-skills-import-folder"
          />
          <Button type="button" size="sm" variant="outline" blocked={picking || reading} onClick={() => void pick()} data-testid="claude-ext-skills-import-pick">
            <FolderOpen aria-hidden className="size-3.5" /> Choose a folder…
          </Button>
        </div>
      ) : (
        <ExtTextField
          key="git"
          label="Git address"
          mono
          value={git}
          onChange={(next) => change({ git: next })}
          locked={reading}
          placeholder="https://example.com/team/skills.git"
          description="An https:// or SSH address, without a user name or password in it. Git uses the sign-in or key you have set up."
          error={missing ? "Enter the address of a repository." : null}
          testId="claude-ext-skills-import-git"
        />
      )}
      {error != null && !reading ? <SkillErrorNotice error={error} looked title="No files to show" testId="claude-ext-skills-import-error" /> : null}
      {replaced && !reading ? (
        <Notice tone="muted" role="status" data-testid="claude-ext-skills-import-replaced">
          <p className="font-medium">A newer look replaced this one</p>
          <p>Its files were not kept. Show the files again to see what is there now.</p>
        </Notice>
      ) : null}
      {reading ? (
        <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground" data-testid="claude-ext-skills-import-reading">
          <Loader2 aria-hidden className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
          Reading the files. A repository can take up to two minutes; you can look at something else meanwhile.
        </p>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" size="sm" variant="outline" onClick={onCancel} data-testid="claude-ext-skills-import-cancel">
          {reading ? "Back to the list" : "Cancel"}
        </Button>
        <Button type="submit" size="sm" aria-disabled={reading || undefined} className={BUSY_BUTTON_CLASS} data-testid="claude-ext-skills-import-look">
          Show files
        </Button>
      </div>
    </form>
  );
}

/* ── Looking at the files ───────────────────────────────────────────────── */

const mayRun = (f: SkillImportFile): boolean => f.executable || f.script;

export interface SkillImportReviewProps {
  preview: SkillImportPreview;
  context: Pick<ExtContext, "turnOpen"> | null;
  allowed: readonly ExtConfigScope[];
  where: ExtConfigScope | null;
  onWhere: (scope: ExtConfigScope) => void;
  importing: boolean;
  error: unknown;
  /** What the import that failed was for, for when nobody knows whether it was made. */
  subject?: ChangeSubject;
  /** Skills of this source the user left out before its files were shown again: they stay out. Every other one is chosen. */
  leftOut?: ReadonlySet<string>;
  headingRef?: RefObject<HTMLHeadingElement | null>;
  /** The skills that were chosen, in the preview's order. */
  onImport: (names: string[]) => void;
  /** The same source again: the copy that was shown is gone. `leftOut`: the skills not chosen now. */
  onLookAgain: (leftOut: ReadonlySet<string>) => void;
  onBack: () => void;
  onCancel: () => void;
}

/** One skill of an import: whether to take it, what it turns on beyond instructions, and its whole SKILL.md. */
function SkillChoice({ skill, chosen, disabled, onChosen }: { skill: SkillImportCandidate; chosen: boolean; disabled: boolean; onChosen: (on: boolean) => void }) {
  const controlId = `claude-ext-skill-import-${useId()}`;
  const [reading, setReading] = useState(false);
  const name = escapeControlChars(skill.name);
  return (
    <li className="min-w-0 space-y-1 py-2 text-xs" data-testid={`claude-ext-skills-import-skill-${skill.name}`}>
      <Field controlId={controlId} className="flex items-start gap-2 space-y-0">
        <input
          id={controlId}
          type="checkbox"
          className="mt-0.5 accent-primary"
          checked={chosen}
          // Read while the import is under way, but not changed: it is what was sent.
          aria-disabled={disabled || undefined}
          onChange={(e) => {
            if (!disabled) onChosen(e.target.checked);
          }}
          data-testid={`claude-ext-skills-import-choose-${skill.name}`}
        />
        <FieldLabel htmlFor={controlId} className="min-w-0 flex-1 text-foreground">
          <span className="block truncate font-medium" title={name}>{name}</span>
          {skill.folder ? <span className="block break-all font-mono text-2xs font-normal text-muted-foreground">{escapeControlChars(skill.folder)}</span> : null}
        </FieldLabel>
      </Field>
      <p className="break-words pl-5 text-muted-foreground">{skill.description ? escapeFreeText(skill.description) : "It does not say what it is for."}</p>
      {skill.turnsOn.length > 0 ? (
        <ul aria-label={`What ${name} turns on`} className="space-y-0.5 pl-5" data-testid={`claude-ext-skills-import-turns-on-${skill.name}`}>
          {skill.turnsOn.map((line, i) => (
            <li key={i} className={cn("break-words rounded px-1.5 py-0.5 text-2xs", EXT_TONE_CLASS.warning)}>{escapeFreeText(line)}</li>
          ))}
        </ul>
      ) : null}
      <Disclosure open={reading} onOpenChange={setReading} label="Read its SKILL.md" className="pl-4" testId={`claude-ext-skills-import-read-${skill.name}`}>
        {/* Shown as written, never as Markdown: what it would make Claude do is in the text itself. */}
        <ExactText text={skill.text} label={`The SKILL.md of ${name}`} testId={`claude-ext-skills-import-text-${skill.name}`} />
      </Disclosure>
    </li>
  );
}

/** Everything an import would add, and the question. Nothing was written yet. */
export function SkillImportReview(p: SkillImportReviewProps) {
  const { preview, importing, error } = p;
  const { skills, files, skipped } = preview;
  // Every one at first, but what was left out of the same source before. The flow draws this anew for every preview.
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set(skills.map((s) => s.name).filter((n) => !p.leftOut?.has(n))));
  const names = skills.map((s) => s.name).filter((n) => chosen.has(n));
  const none = names.length === 0;
  const running = files.filter(mayRun).length;
  const turning = skills.filter((s) => s.turnsOn.length > 0).length;
  const total = files.reduce((sum, f) => sum + f.size, 0);
  const gone = error instanceof ClaudeExtApiError && (error.code === "not-found" || error.code === "ext-changed");
  const plugins = skipped.some((s) => /\bPlugins tab\b/.test(s.reason));
  const noneId = useId();
  return (
    <section aria-labelledby="claude-ext-skills-import-title" className="space-y-4" data-testid="claude-ext-skills-import-review">
      <div className="space-y-1">
        <h3 id="claude-ext-skills-import-title" ref={p.headingRef} tabIndex={-1} className="text-sm font-medium focus-visible:outline-none">
          {skills.length === 1 ? "Import this skill?" : `Import these ${skills.length} skills?`}
        </h3>
        <p className="break-all font-mono text-2xs text-muted-foreground">{escapeControlChars(preview.source)}</p>
      </div>

      <ul aria-label="Skills" className="divide-y divide-border/60">
        {skills.map((s) => (
          <SkillChoice
            key={s.name}
            skill={s}
            chosen={chosen.has(s.name)}
            disabled={importing}
            onChosen={(on) =>
              setChosen((c) => {
                const next = new Set(c);
                if (on) next.add(s.name);
                else next.delete(s.name);
                return next;
              })
            }
          />
        ))}
      </ul>

      <div className="space-y-1.5">
        <p id="claude-ext-skills-import-files-label" className="text-xs font-medium text-muted-foreground">
          {plural(files.length, "file")}, {formatBytes(total)}
        </p>
        <ul
          aria-labelledby="claude-ext-skills-import-files-label"
          tabIndex={0}
          className="max-h-64 divide-y divide-border/60 overflow-y-auto rounded-md border border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="claude-ext-skills-import-files"
        >
          {files.map((f) => (
            <li key={f.path} className="flex items-start gap-2 px-3 py-1.5 text-2xs" data-testid="claude-ext-skills-import-file">
              <span className="min-w-0 flex-1 break-all font-mono">{escapeControlChars(f.path)}</span>
              {f.executable ? <span className={cn("shrink-0 rounded px-1.5", EXT_TONE_CLASS.warning)}>Executable</span> : null}
              {f.script ? <span className={cn("shrink-0 rounded px-1.5", EXT_TONE_CLASS.warning)}>Script</span> : null}
              <span className="shrink-0 tabular-nums text-muted-foreground">{formatBytes(f.size)}</span>
            </li>
          ))}
        </ul>
      </div>

      {skipped.length > 0 ? (
        <div className="space-y-1.5" data-testid="claude-ext-skills-import-skipped">
          <p id="claude-ext-skills-import-skipped-label" className="text-xs font-medium text-muted-foreground">Left out</p>
          <ul aria-labelledby="claude-ext-skills-import-skipped-label" className="divide-y divide-border/60 rounded-md border border-border">
            {skipped.map((s, i) => (
              <li key={`${i} ${s.folder}`} className="space-y-0.5 px-3 py-1.5 text-2xs" data-testid="claude-ext-skills-import-skipped-row">
                <p className="break-all font-mono">{s.folder === "" ? "This folder" : escapeControlChars(s.folder)}</p>
                <p className="break-words text-muted-foreground">{escapeFreeText(s.reason)}</p>
              </li>
            ))}
          </ul>
          {plugins ? (
            <Button type="button" size="sm" variant="outline" onClick={() => selectClaudeExtTab("plugins")} data-testid="claude-ext-skills-import-open-plugins">
              Open Plugins
            </Button>
          ) : null}
        </div>
      ) : null}

      <Notice tone={running > 0 || turning > 0 ? "warning" : "muted"} icon={<AlertTriangle className="size-3.5" />} data-testid="claude-ext-skills-import-warning">
        {running > 0
          ? <p>{running === 1 ? "One of these files is a program or script" : `${running} of these files are programs or scripts`}. Claude can run them on this computer with your permissions when it uses the skill.</p>
          : null}
        {turning > 0
          ? <p>{turning === 1 ? "One skill turns on more than instructions" : `${turning} skills turn on more than instructions`}: read what is listed under {turning === 1 ? "its name" : "their names"}.</p>
          : null}
        {running === 0 && turning === 0 ? <p>Claude follows a skill's text as instructions. Import it only if you trust where it comes from.</p> : null}
      </Notice>

      <ScopePicker value={p.where} onChange={p.onWhere} allowed={p.allowed} disabled={importing} testId="claude-ext-skills-import-scope" />

      {error != null ? (
        <SkillErrorNotice
          error={error}
          title="The import was not made"
          subject={p.subject}
          testId="claude-ext-skills-import-error"
          action={
            gone ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => p.onLookAgain(new Set(skills.map((s) => s.name).filter((n) => !chosen.has(n))))}
                data-testid="claude-ext-skills-import-look-again"
              >
                Show files again
              </Button>
            ) : undefined
          }
        />
      ) : null}
      <TurnOpenNote context={p.context} />
      {none ? <p id={noneId} className="text-2xs text-muted-foreground" data-testid="claude-ext-skills-import-none">Choose at least one skill to import.</p> : null}

      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" className="mr-auto" blocked={importing} onClick={p.onBack} data-testid="claude-ext-skills-import-back">
          Choose something else
        </Button>
        <Button type="button" size="sm" variant="outline" blocked={importing} onClick={p.onCancel} data-testid="claude-ext-skills-import-cancel">
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          blocked={importing || none}
          aria-describedby={none ? noneId : undefined}
          onClick={() => p.onImport(names)}
          data-testid="claude-ext-skills-import-submit"
        >
          {importing ? "Importing…" : names.length === 1 ? "Import skill" : `Import ${names.length} skills`}
        </Button>
      </div>
    </section>
  );
}

/* ── The flow ───────────────────────────────────────────────────────────── */

export interface SkillImportFlowProps {
  scope: ExtScope;
  /** Null until the list was read: then only "All my projects" is offered. */
  context: ExtContext | null;
  /** Cancelled, or imported. */
  onClose: () => void;
}

/** The form's fields for a source; empty for none. */
const sourceOf = (request: SkillImportPreviewRequest | null): SourceFormProps["source"] =>
  request?.path !== undefined ? { kind: "folder", folder: request.path, git: "" }
  : request?.git !== undefined ? { kind: "git", folder: "", git: request.git }
  : { kind: "folder", folder: "", git: "" };

/** Choose a folder or a Git address, look at its files, then import exactly those. */
export function SkillImportFlow({ scope, context, onClose }: SkillImportFlowProps) {
  const flow = useSkillImport(scope, onClose);
  // A look begun before this opened (another tab, a closed window) shows its source, as it was given.
  const [source, setSource] = useState<SourceFormProps["source"]>(() => sourceOf(flow.request));
  /** What was left out of a source whose files are shown again. */
  const [carried, setCarried] = useState<{ source: string; leftOut: ReadonlySet<string> } | null>(null);
  const [where, setWhere] = useState<ExtConfigScope | null>(null);
  const allowed = allowedSkillScopes(context);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const shown = flow.reading ? null : flow.preview;
  const shownId = shown?.previewId;
  /** Puts where the files came from into the form: it was never filled in here when the preview was begun before this opened. */
  const restoreSource = (request: SkillImportPreviewRequest) =>
    setSource((s) => (request.path !== undefined ? { ...s, kind: "folder", folder: request.path } : { ...s, kind: "git", git: request.git }));
  useEffect(() => {
    if (shownId) headingRef.current?.focus();
  }, [shownId]);

  if (!shown) {
    return (
      <SkillSourceForm
        reading={flow.reading}
        error={flow.error}
        replaced={flow.replaced}
        onLook={(request) => void flow.look(request)}
        // A copy under way goes on, and its answer is kept: the Import button then says what became of it.
        onCancel={() => {
          if (!flow.reading) flow.discard();
          onClose();
        }}
        source={source}
        onSource={(patch) => setSource((s) => ({ ...s, ...patch }))}
      />
    );
  }
  return (
    <SkillImportReview
      // What was chosen belongs to one preview.
      key={shown.previewId}
      preview={shown}
      context={context}
      allowed={allowed}
      where={where}
      onWhere={setWhere}
      importing={flow.importing}
      error={flow.error}
      subject={flow.subject ?? undefined}
      leftOut={carried?.source === shown.source ? carried.leftOut : undefined}
      headingRef={headingRef}
      onImport={(names) => void flow.install(skillScopeChoice(where, allowed), names)}
      onLookAgain={(leftOut) => {
        const request = previewRequest(shown.source);
        setCarried({ source: shown.source, leftOut });
        restoreSource(request);
        void flow.look(request);
      }}
      onBack={() => {
        setCarried(null);
        restoreSource(previewRequest(shown.source));
        flow.discard();
      }}
      onCancel={() => {
        flow.discard();
        onClose();
      }}
    />
  );
}
