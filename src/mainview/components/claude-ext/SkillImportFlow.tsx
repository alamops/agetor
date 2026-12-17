import { useEffect, useId, useRef, useState, type FormEvent, type RefObject } from "react";
import { AlertTriangle, FolderOpen, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Field, Label } from "@/components/ui/field";
import { Notice } from "@/components/ui/notice";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { api, ClaudeExtApiError } from "@/lib/api";
import {
  claudeExtJobOf,
  dismissClaudeExtJob,
  getClaudeExtState,
  isClaudeExtBusy,
  runClaudeExtAction,
  useClaudeExt,
  type ClaudeExtState,
} from "@/lib/claude-ext-store";
import { EXT_TONE_CLASS } from "@/lib/claude-ext-view";
import { formatBytes } from "@/lib/retention-prefs";
import { cn } from "@/lib/utils";
import type {
  ExtConfigScope,
  ExtContext,
  ExtScope,
  SkillImportFile,
  SkillImportPreview,
  SkillImportPreviewRequest,
  SkillScope,
} from "../../../shared/claude-ext.ts";
import { escapeControlChars, escapeFreeText } from "../../../shared/terminal-text.ts";
import { BUSY_BUTTON_CLASS, errorText, leftToDo, toastFailure, useMountedRef } from "./common.tsx";
import { ExtTextField } from "./fields.tsx";
import { ScopePicker } from "./ScopePicker.tsx";
import { allowedSkillScopes, SkillErrorNotice, skillScopeChoice, TurnOpenNote } from "./SkillCreateForm.tsx";

const PREVIEW_KEY = "skill-import-preview";
const IMPORT_KEY = "skill-import";

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;
const names = (list: readonly string[]): string => (list.length > 3 ? `${list.slice(0, 3).join(", ")} and ${list.length - 3} more` : list.join(", "));

/* ── State ──────────────────────────────────────────────────────────────── */

/** An import begun earlier on this scope, for the tab's Import button. */
export function skillImportProgress(state: ClaudeExtState, scope: ExtScope, now: number = Date.now()): "reading" | "ready" | null {
  if (isClaudeExtBusy(state, scope, PREVIEW_KEY)) return "reading";
  return previewOf(state, scope, now) ? "ready" : null;
}

/** The preview a job brought, unless the core dropped it before `since`. */
function previewOf(state: ClaudeExtState, scope: ExtScope, since: number): SkillImportPreview | null {
  const job = claudeExtJobOf(state, scope, PREVIEW_KEY);
  const preview = job?.state === "done" ? (job.result as SkillImportPreview) : null;
  return preview && preview.expiresAt > since ? preview : null;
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
  importing: boolean;
  /** Of the last preview, or of the last import while `preview` is shown. */
  error: unknown;
  look(request: SkillImportPreviewRequest): Promise<void>;
  /** Back to choosing a source. */
  discard(): void;
  install(to: SkillScope): Promise<void>;
}

/**
 * Preview, then import. A preview that takes long is a job of the store, so one that ends while another tab is open is shown when
 * the user comes back.
 */
export function useSkillImport(scope: ExtScope, onDone: () => void): SkillImport {
  const state = useClaudeExt();
  const mounted = useMountedRef();
  const [answer, setAnswer] = useState<SkillImportPreview | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  // Compared once: a preview that expires under the user's eyes stays, and the core says so when it is imported.
  const [openedAt] = useState(Date.now);
  const job = claudeExtJobOf(state, scope, PREVIEW_KEY);
  const preview = answer ?? previewOf(state, scope, openedAt);

  const dismissJob = (): void => {
    // The state of now: this can run long after the render it belongs to.
    const ended = claudeExtJobOf(getClaudeExtState(), scope, PREVIEW_KEY);
    if (ended) dismissClaudeExtJob(ended.id);
  };

  const discard = (): void => {
    setAnswer(null);
    setFailure(null);
    dismissJob();
  };

  return {
    reading: isClaudeExtBusy(state, scope, PREVIEW_KEY),
    preview,
    importing: isClaudeExtBusy(state, scope, IMPORT_KEY),
    error: failure ?? (job?.state === "failed" ? job.error : null),
    discard,

    async look(request) {
      discard();
      try {
        const found = await runClaudeExtAction({ scope, key: PREVIEW_KEY, readOnly: true, run: () => api.previewClaudeExtSkillImport(scope, request) });
        setAnswer(found);
      } catch (e) {
        setFailure(e);
      }
    },

    async install(to) {
      if (!preview) return;
      setFailure(null);
      try {
        const made = await runClaudeExtAction({
          scope,
          key: IMPORT_KEY,
          run: () => api.importClaudeExtSkills(scope, { previewId: preview.previewId, scope: to }),
        });
        dismissJob();
        toast.success(`Imported ${names(made.names)}`, { description: leftToDo(made) });
        if (mounted.current) onDone();
      } catch (e) {
        if (mounted.current) setFailure(e);
        else toastFailure("The import was not made", e);
      }
    },
  };
}

/* ── Choosing a source ──────────────────────────────────────────────────── */

type SourceKind = "folder" | "git";

interface SourceFormProps {
  reading: boolean;
  error: unknown;
  onLook: (request: SkillImportPreviewRequest) => void;
  onCancel: () => void;
  source: { kind: SourceKind; folder: string; git: string };
  onSource: (patch: Partial<SourceFormProps["source"]>) => void;
}

function SkillSourceForm({ reading, error, onLook, onCancel, source, onSource }: SourceFormProps) {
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
        <h3 id={headingId} ref={headingRef} tabIndex={-1} className="text-sm font-semibold focus-visible:outline-none">Import skills</h3>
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
  headingRef?: RefObject<HTMLHeadingElement | null>;
  onImport: () => void;
  /** The same source again: the copy that was shown is gone. */
  onLookAgain: () => void;
  onBack: () => void;
  onCancel: () => void;
}

/** Everything an import would add, and the question. Nothing was written yet. */
export function SkillImportReview(p: SkillImportReviewProps) {
  const { preview, importing, error } = p;
  const { skills, files } = preview;
  const running = files.filter(mayRun).length;
  const total = files.reduce((sum, f) => sum + f.size, 0);
  const gone = error instanceof ClaudeExtApiError && (error.code === "not-found" || error.code === "ext-changed");
  return (
    <section aria-labelledby="claude-ext-skills-import-title" className="space-y-4" data-testid="claude-ext-skills-import-review">
      <div className="space-y-1">
        <h3 id="claude-ext-skills-import-title" ref={p.headingRef} tabIndex={-1} className="text-sm font-semibold focus-visible:outline-none">
          {skills.length === 1 ? "Import this skill?" : `Import these ${skills.length} skills?`}
        </h3>
        <p className="break-all font-mono text-2xs text-muted-foreground">{escapeControlChars(preview.source)}</p>
      </div>

      <ul aria-label="Skills" className="max-h-40 space-y-2 overflow-y-auto" tabIndex={0}>
        {skills.map((s) => (
          <li key={s.name} className="min-w-0 text-xs" data-testid={`claude-ext-skills-import-skill-${s.name}`}>
            <p className="truncate font-medium" title={s.name}>{s.name}</p>
            <p className="break-words text-muted-foreground">{s.description ? escapeFreeText(s.description) : "It does not say what it is for."}</p>
          </li>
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

      <Notice tone={running > 0 ? "warning" : "muted"} icon={<AlertTriangle className="size-3.5" />} data-testid="claude-ext-skills-import-warning">
        {running > 0
          ? `${running === 1 ? "One of these files is a program or script" : `${running} of these files are programs or scripts`}. Claude can run them on this computer with your permissions when it uses the skill.`
          : "Claude follows a skill's text as instructions. Import it only if you trust where it comes from."}
      </Notice>

      <ScopePicker value={p.where} onChange={p.onWhere} allowed={p.allowed} disabled={importing} testId="claude-ext-skills-import-scope" />

      {error != null ? (
        <SkillErrorNotice
          error={error}
          title="The import was not made"
          testId="claude-ext-skills-import-error"
          action={
            gone ? (
              <Button type="button" size="sm" variant="outline" onClick={p.onLookAgain} data-testid="claude-ext-skills-import-look-again">
                Show files again
              </Button>
            ) : undefined
          }
        />
      ) : null}
      <TurnOpenNote context={p.context} />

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
          aria-disabled={importing || undefined}
          className={BUSY_BUTTON_CLASS}
          onClick={() => {
            if (!importing) p.onImport();
          }}
          data-testid="claude-ext-skills-import-submit"
        >
          {importing ? "Importing…" : skills.length === 1 ? "Import skill" : `Import ${skills.length} skills`}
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

/** Choose a folder or a Git address, look at its files, then import exactly those. */
export function SkillImportFlow({ scope, context, onClose }: SkillImportFlowProps) {
  const flow = useSkillImport(scope, onClose);
  const [source, setSource] = useState<SourceFormProps["source"]>({ kind: "folder", folder: "", git: "" });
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
        onLook={(request) => void flow.look(request)}
        // A copy under way goes on: the Import button then says what became of it.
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
      preview={shown}
      context={context}
      allowed={allowed}
      where={where}
      onWhere={setWhere}
      importing={flow.importing}
      error={flow.error}
      headingRef={headingRef}
      onImport={() => void flow.install(skillScopeChoice(where, allowed))}
      onLookAgain={() => {
        const request = previewRequest(shown.source);
        restoreSource(request);
        void flow.look(request);
      }}
      onBack={() => {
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
