import { useEffect, useRef, useState } from "react";
import { FilePlus, FolderPlus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { iconForRef, refBasename } from "@/lib/file-icons";
import { captureDroppedOrPastedItems } from "@/lib/capture-refs";
import type { CaptureResult } from "@/lib/capture-refs";
import { api } from "@/lib/api";
import type { TaskReference } from "../../../shared/types.ts";

export { captureDroppedOrPastedItems, type CapturedItem, type CaptureResult } from "@/lib/capture-refs";

/**
 * Shared decision ladder for the "what happened to my drop/paste" hint,
 * used by this component's own onDrop plus NewTaskForm's reportCapture and
 * RunPanel's reportSendCapture. Keep the condition order in sync across all
 * three call sites even when the wording differs per surface:
 *
 *   1. `error`                                    -> attach-failure message
 *   2. `skippedFolders > 0 && items.length > 0`    -> partial success (files
 *      landed, a folder didn't) — never gated on `!items.length`, so a
 *      partial success doesn't silently swallow the folder failure.
 *   3. `skippedFolders > 0` (nothing attached)     -> folder-only failure
 *   4. `skipped > 0 && !items.length`               -> "nothing to attach"
 *   5. otherwise                                    -> no hint (null)
 *
 * `skipped` and `skippedFolders` are disjoint counters (folders never
 * increment `skipped`), so don't compare them against each other.
 */
export function dropHintMessage(
  { items, skipped, skippedFolders, error }: Pick<CaptureResult, "items" | "skipped" | "skippedFolders" | "error">,
  messages: { partialFolder: string; allFolder: string; nothingToAttach: string },
): string | null {
  if (error) return `Couldn't attach: ${error}`;
  if (skippedFolders > 0 && items.length > 0) return messages.partialFolder;
  if (skippedFolders > 0) return messages.allFolder;
  if (skipped > 0 && !items.length) return messages.nothingToAttach;
  return null;
}

const REFS_HELP = "Attach files or folders with the buttons or drag from Finder. Absolute paths are inlined into the prompt as text.";

interface Props {
  refs: TaskReference[];
  onChange: (refs: TaskReference[]) => void;
  /** `expandable` = full <details> block w/ header (NewTaskForm).
   *  `inline`    = compact chip row above the send textarea (RunPanel). */
  variant: "expandable" | "inline";
  /** Label for the expandable summary. Ignored for `inline`. */
  label?: string;
  /** Folder the native picker opens in. Usually the task's workdir. */
  startingFolder?: string;
  /** Extra className on the outer container. */
  className?: string;
}

/** Dedupe additions against an existing list, returning a new array. */
export function mergeRefs(
  existing: TaskReference[],
  additions: TaskReference[],
): TaskReference[] {
  if (!additions.length) return existing;
  const seen = new Set(existing.map((r) => r.path));
  const fresh = additions.filter((r) => r.path && !seen.has(r.path));
  if (!fresh.length) return existing;
  return [...existing, ...fresh];
}

export function ReferencesPicker({
  refs,
  onChange,
  variant,
  label = "Files / Folders",
  startingFolder,
  className,
}: Props) {
  const [dragging, setDragging] = useState(false);
  const [picking, setPicking] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  // Local open state for the expandable variant. We auto-open the section
  // the first time refs flip from empty → non-empty so adding the first
  // file reveals the list — but never force it open afterwards, so the
  // user can collapse the section while there's still content inside.
  const [open, setOpen] = useState(refs.length > 0);
  const wasEmptyRef = useRef(refs.length === 0);
  useEffect(() => {
    if (wasEmptyRef.current && refs.length > 0) setOpen(true);
    wasEmptyRef.current = refs.length === 0;
  }, [refs.length]);
  // What is picked or dropped lands after a wait: it is added to what is attached by then, not to the list of the click.
  const refsRef = useRef(refs);
  refsRef.current = refs;
  const append = (additions: TaskReference[]) => {
    const next = mergeRefs(refsRef.current, additions);
    if (next !== refsRef.current) onChange(next);
  };

  const remove = (p: string) => onChange(refs.filter((r) => r.path !== p));

  // Native macOS open-panel. WKWebView never exposes `File.path`, so an
  // `<input type=file>` can't give us a real path — the native panel can.
  const pick = async (mode: "files" | "folder") => {
    if (picking) return;
    setHint(null);
    setPicking(true);
    try {
      const picked = await api.pickRefs(mode, startingFolder);
      if (picked.length) append(picked);
    } catch (e) {
      setHint(`Couldn't open the picker: ${(e as Error).message}`);
    } finally {
      setPicking(false);
    }
  };

  const onDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragging(false);
    setHint(null);
    const result = await captureDroppedOrPastedItems(e.dataTransfer, { kind: "drop" });
    setHint(dropHintMessage(result, {
      partialFolder: "Attached the files — one folder couldn't be attached; use the folder picker above.",
      allFolder: "Couldn't attach the folder — use the folder picker above instead.",
      nothingToAttach: "Drag a file from Finder, or a screenshot from the macOS thumbnail.",
    }));
    append(result.items.map((i) => i.ref));
  };

  const onDragOver = (e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    setDragging(true);
  };

  const onDragLeave = (e: React.DragEvent) => {
    if (e.currentTarget === e.target) setDragging(false);
  };

  const chips = refs.length > 0 && (
    <ul className="flex flex-wrap gap-1">
      {refs.map((r) => {
        const Icon = iconForRef(r);
        return (
          <li
            key={r.path}
            title={r.path}
            data-testid="refs-chip"
            className="inline-flex max-w-full items-center gap-1 rounded-md border border-border/60 bg-card px-1.5 py-0.5 text-[11px]"
          >
            <Icon className="size-3 shrink-0 opacity-70" />
            <span className="truncate font-mono">
              {refBasename(r.path)}{r.isDirectory ? "/" : ""}
            </span>
            <button
              type="button"
              onClick={() => remove(r.path)}
              data-testid="refs-remove"
              className="-mr-0.5 ml-0.5 rounded-sm p-0.5 text-muted-foreground hover:text-foreground hover:bg-accent/40"
              title="Remove"
            >
              <X className="size-3" />
            </button>
          </li>
        );
      })}
    </ul>
  );

  // Buttons used in both variants. The expandable variant nests them inside
  // a `<summary>`, which auto-toggles `<details>` on any click — so we have
  // to stop propagation on the button clicks, or else picking files also
  // collapses/expands the section.
  const buttons = (
    <div className="flex items-center gap-1">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        disabled={picking}
        data-testid="refs-pick-files"
        className="h-8 gap-1 px-2.5 text-xs"
        onClick={(e) => { e.stopPropagation(); void pick("files"); }}
      >
        <FilePlus className="size-3.5" aria-hidden /> Files
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        disabled={picking}
        data-testid="refs-pick-folder"
        className="h-8 gap-1 px-2.5 text-xs"
        onClick={(e) => { e.stopPropagation(); void pick("folder"); }}
      >
        <FolderPlus className="size-3.5" aria-hidden /> Folder
      </Button>
    </div>
  );

  const dropOverlay = dragging && (
    <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-md bg-primary/10 text-xs font-medium text-primary">
      Drop files or folders to attach
    </div>
  );

  if (variant === "inline") {
    // When empty, render a single compact row (no placeholder strip) — the
    // send box already has the textarea below to spell out the intent.
    return (
      <div
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        data-testid="refs-dropzone-inline"
        className={cn(
          "relative rounded-md border border-dashed border-border/60 bg-card/40 px-1.5 py-1",
          dragging && "border-primary/60 bg-primary/5",
          className,
        )}
      >
        {refs.length > 0 ? (
          <div className="space-y-1">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1">{chips}</div>
              {buttons}
            </div>
          </div>
        ) : (
          <div className="flex items-center justify-end">{buttons}</div>
        )}
        {hint && <p className="mt-1 text-3xs text-muted-foreground">{hint}</p>}
        {dropOverlay}
      </div>
    );
  }

  return (
    <details
      open={open}
      onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}
      data-testid="refs-dropzone-expandable"
      className={cn(
        "relative rounded-md border border-input bg-background/40 px-2.5 py-1.5",
        dragging && "border-primary/60 bg-primary/5",
        className,
      )}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <summary
        data-testid="refs-summary"
        className="flex min-h-8 cursor-pointer items-center justify-between gap-2 text-xs font-medium text-muted-foreground"
      >
        <span className="inline-flex items-center gap-1">
          {label}{" "}
          {refs.length > 0 && <span className="font-mono">({refs.length})</span>}
        </span>
        {buttons}
      </summary>
      <div className="mt-1.5 space-y-1">
        {refs.length > 0
          ? chips
          : <p className="text-3xs text-muted-foreground">No files attached yet.</p>}
        {/* Plain text, not an InfoTip: this picker renders inside the Git launch dialogs, where a
            portaled tip's Escape would close the dialog and drop the draft (docs/architecture/task-launch-ui.md). */}
        <p className="text-3xs text-muted-foreground">{REFS_HELP}</p>
        {hint && <p className="text-3xs text-muted-foreground">{hint}</p>}
      </div>
      {dropOverlay}
    </details>
  );
}
