// Shared `react-markdown` `img` override that renders a markdown
// `![alt](src)` reference as a real inline image when `src` resolves to a
// local file, and degrades to a labeled chip otherwise (missing file,
// non-image extension, or a blank/unrecoverable src) — never the browser's
// broken-image glyph. One component backs every markdown surface in the
// webview (assistant/user bubbles, tagged segments, the plan-approval
// preview, PlanDialog, GitHub bodies — see `md-components.tsx`), per
// docs/plans/markdown-image-rendering.md D2.
//
// `MdImageScopeContext` exists because `react-markdown`'s `components.img`
// is invoked deep inside the render tree with no access to the surrounding
// task — `AssistantBlock` (RunPanel.tsx) has no task props to thread a
// `taskId`/roots pair through, and threading it via props would mean
// touching every intermediate component (`AssistantBlock`, `MessageSegments`,
// `TmuxPromptCard`, …) for one value. A context provided once around
// `RunEventList`'s body (and once in `PlanDialog`) reaches every consumer
// without prop drilling; `GitHubDialog` renders with the empty default scope
// since it has no task.
//
// `MdImageScope.allowLocal` gates whether a `local`/`file` source may touch
// the filesystem at all. Third-party markdown — a GitHub PR/issue/comment
// body, rendered through `GitHubDialog`'s scope-less default — is a
// different trust tier than the user's own agent transcript: a relative or
// absolute local path embedded there must never turn into a real
// `/files/preview` request or an `openPath` call, so it renders as a
// neutral, non-clickable `file` chip instead (see the `!allowLocal` branch
// below). `RunEventList` (RunPanel.tsx) and `PlanDialog` both scope their
// own agent output with `allowLocal: true`; `EMPTY_MD_IMAGE_SCOPE`
// (GitHubDialog's default) is `allowLocal: false` — fail-closed, no
// provider means no filesystem access. Remote (`https?:`) images render the
// same either way; there's no local-filesystem exposure to gate there.
//
// Only inline elements (`span`/`img`/`button`) are ever returned for the
// image/chip content itself: the override renders inside a markdown `<p>`,
// and a block-level element there would both be invalid DOM nesting and
// defeat the `.agetor-md` owl-spacing rule (`index.css`, `> * + *`), which a
// wrapper `<div>` silently breaks.
//
// Candidates: a relative markdown ref (claude-code's ground truth, e.g.
// `docs/shot.png`) is resolved against the task's roots in order —
// worktree first, then workdir — so a task whose worktree was later torn
// down still finds the file via the source repo (D5). `MdImage` tries each
// absolute candidate as an `<img src>` in turn via `onError`, falling back
// to a chip only once every candidate has failed. The fallback tells *why*
// (`data-reason`): amber `not-found` only when every candidate 404'd; a 413
// (`too-large`), a 403 where the core can't read the file for a preview
// (`denied` — on macOS, a privacy-protected folder) or any other failure
// (`unavailable`) draws the neutral chip from `lib/preview-copy.ts`. Every
// local fallback still opens the file through `/open-path`.
import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import type React from "react";
import type { KeyboardEvent, MouseEvent } from "react";
import { ImageOff } from "lucide-react";
import { cn } from "@/lib/utils";
import { api, ApiError } from "@/lib/api";
import { iconForRef, refBasename } from "@/lib/file-icons";
import { classifyMdImageSrc } from "@/lib/md-image";
import { linkMenu, openLink } from "@/lib/open-link";
import { NEUTRAL_CHIP_CLASS, previewFailureTitle } from "@/lib/preview-copy";
import { AuthedImg } from "@/components/ui/authed-img";
import { AttachmentNotFoundDialog, AttachmentOpenErrorDialog } from "./AttachmentDialogs";
import type { MdComponents } from "./md-components";

/** Task-scoped context `MdImage` reads to resolve a relative `src`, to pass
 *  `taskId` through to `api.openPath`, and to gate
 *  whether a `local`/`file` source may touch the filesystem at all
 *  (`allowLocal` — see the file-header comment). */
export interface MdImageScope {
  taskId?: string;
  roots: readonly (string | null | undefined)[];
  allowLocal: boolean;
}

/** Default scope for a markdown surface with no task context (GitHub PR/
 *  issue/comment bodies) — fail-closed: no provider means no local
 *  filesystem access, so a local/relative ref there renders as a neutral,
 *  non-clickable `file` chip (the `!allowLocal` branch below) instead of
 *  resolving against an empty root list. */
export const EMPTY_MD_IMAGE_SCOPE: MdImageScope = Object.freeze({ roots: [], allowLocal: false });

export const MdImageScopeContext = createContext<MdImageScope>(EMPTY_MD_IMAGE_SCOPE);

const IMAGE_CLASS =
  "max-h-96 max-w-full h-auto object-contain rounded-md border border-border/60 cursor-pointer align-middle";
const CAPTION_CLASS = "max-w-full truncate text-[10px] text-muted-foreground";
const FALLBACK_CHIP_CLASS =
  "inline-flex max-w-full items-center gap-1 rounded border border-warning/40 bg-warning/10 px-1.5 py-0.5 font-mono text-[10px] text-warning";
const FILE_CHIP_CLASS =
  "inline-flex max-w-full items-center gap-1 rounded border border-border/60 bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground hover:bg-muted/60";
const EMPTY_CHIP_CLASS =
  "inline-flex items-center gap-1 rounded border border-border/60 bg-muted/40 px-1.5 py-0.5 text-[10px] text-muted-foreground";

/** Stop a click/keypress from doing anything the markdown container's own
 *  handlers would (e.g. `GitHubDialog` renders markdown inside clickable
 *  list rows — see `ghMdLink`'s comment in `GitHubDialog.tsx:132-135`),
 *  before running `run`. An image that is itself a link (`[![…](img)](url)`,
 *  a badge) opens what it links to, as the link around it does. */
function stopAnd(
  e: MouseEvent | KeyboardEvent,
  run: () => void,
) {
  const link = linkAround(e);
  if (link && e.type === "click") return;
  e.preventDefault();
  e.stopPropagation();
  if (link) link.click();
  else run();
}

const linkAround = (e: { currentTarget: EventTarget }) => (e.currentTarget as Element).closest<HTMLAnchorElement>('a[href]:not([href="#"])');

const imageMenu = (url: string) => (e: MouseEvent) => {
  if (!linkAround(e)) linkMenu(url)(e);
};

function isActivationKey(e: KeyboardEvent): boolean {
  return e.key === "Enter" || e.key === " ";
}

export const MdImage: NonNullable<MdComponents["img"]> = ({ src, alt, title, node: _node }) => {
  const { taskId, roots, allowLocal } = useContext(MdImageScopeContext);
  const source = useMemo(() => classifyMdImageSrc(src, roots), [src, roots]);

  const [candidateIndex, setCandidateIndex] = useState(0);
  const [failed, setFailed] = useState(false);
  // The last candidate the preview route refused as too large (413). The file
  // exists, so the chip must not say "not found", and a smaller file at a
  // later candidate (an older copy in the workdir) must not stand in for it.
  const [tooLarge, setTooLarge] = useState(false);
  // Any candidate answered 403 (the core couldn't read it for a preview) or
  // failed some other way (network, decode, 5xx). Neither says the file is
  // gone, so the final chip must not claim "not found".
  const [sawDenied, setSawDenied] = useState(false);
  const [sawError, setSawError] = useState(false);
  const [notFoundPath, setNotFoundPath] = useState<string | null>(null);
  const [openError, setOpenError] = useState<{ path: string; message: string } | null>(null);

  // A new `source` means a fresh classification — either a new `src`, or the
  // same `src` re-resolved against new `roots` (e.g. a task's worktree
  // materializes mid-session, growing the candidate list) — so the previous
  // candidate index / failed flag belonged to the old classification and
  // must not survive as a permanent chip.
  useEffect(() => {
    setCandidateIndex(0);
    setFailed(false);
    setTooLarge(false);
    setSawDenied(false);
    setSawError(false);
  }, [source]);

  const openLocalPath = async (path: string) => {
    try {
      const result = await api.openPath({ path, taskId });
      if (!result.opened) {
        setOpenError({ path, message: "The OS declined to open this file." });
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        setNotFoundPath(path);
      } else {
        const message = e instanceof Error ? e.message : String(e);
        setOpenError({ path, message });
      }
    }
  };


  let content: React.ReactNode;

  if (source.kind === "empty") {
    content = (
      <span data-testid="md-image-empty" className={EMPTY_CHIP_CLASS}>
        <ImageOff className="size-3" aria-hidden />
        {alt || "image"}
      </span>
    );
  } else if (source.kind === "remote") {
    if (failed) {
      const label = alt || source.url;
      content = (
        <button
          type="button"
          data-testid="md-image-fallback"
          title={`Image not found: ${source.url}`}
          onClick={(e) => stopAnd(e, () => openLink(source.url, e))}
          onContextMenu={imageMenu(source.url)}
          className={FALLBACK_CHIP_CLASS}
        >
          <ImageOff className="size-3 shrink-0" aria-hidden />
          <span className="truncate">{label}</span>
        </button>
      );
    } else {
      content = (
        <span className="inline-flex max-w-full flex-col items-start gap-0.5 align-middle">
          <img
            data-testid="md-image"
            data-md-src={src}
            src={source.url}
            alt={alt ?? ""}
            title={title ?? source.url}
            aria-label={alt || `Open ${refBasename(source.url)}`}
            loading="lazy"
            decoding="async"
            role="button"
            tabIndex={0}
            onClick={(e) => stopAnd(e, () => openLink(source.url, e))}
            onContextMenu={imageMenu(source.url)}
            onKeyDown={(e) => {
              if (isActivationKey(e)) stopAnd(e, () => openLink(source.url));
            }}
            onError={() => setFailed(true)}
            className={IMAGE_CLASS}
          />
          {alt && (
            <span data-testid="md-image-caption" className={CAPTION_CLASS}>
              {alt}
            </span>
          )}
        </span>
      );
    }
  } else if (!allowLocal && (source.kind === "file" || source.kind === "local")) {
    // Different trust tier (see the file-header comment): a scope with
    // `allowLocal: false` (GitHub PR/issue/comment bodies, via
    // `EMPTY_MD_IMAGE_SCOPE`) must never resolve a local/relative path
    // against the filesystem — no `api.filePreviewUrl`, no `openPath`. Render
    // a neutral, non-interactive chip (a `<span>`, not a `<button>` — there
    // is deliberately nothing to click) with the same styling as the
    // ordinary non-image `file` chip below.
    const Icon = iconForRef({ path: source.path, isDirectory: source.path.endsWith("/") });
    content = (
      <span
        data-testid="md-image-file"
        title={`Local file (not rendered here): ${source.path}`}
        className={FILE_CHIP_CLASS}
      >
        <Icon className="size-3 shrink-0" aria-hidden />
        <span className="truncate">{refBasename(source.path)}</span>
      </span>
    );
  } else if (source.kind === "file") {
    const Icon = iconForRef({ path: source.path, isDirectory: source.path.endsWith("/") });
    content = (
      <button
        type="button"
        data-testid="md-image-file"
        title={source.path}
        onClick={(e) =>
          stopAnd(e, () => void openLocalPath(source.candidates[0] ?? source.path))
        }
        className={FILE_CHIP_CLASS}
      >
        <Icon className="size-3 shrink-0" aria-hidden />
        <span className="truncate">{refBasename(source.path)}</span>
      </button>
    );
  } else {
    // source.kind === "local", allowLocal === true here (the branch above
    // already caught the !allowLocal case for both "file" and "local").
    if (source.candidates.length === 0 || failed) {
      const path = source.path;
      // Precedence: a proven size refusal, then a read refusal, then any other
      // failure; amber "not found" only when every candidate 404'd.
      const reason = tooLarge
        ? "too-large"
        : sawDenied
          ? "denied"
          : sawError
            ? "unavailable"
            : "not-found";
      const title =
        reason === "too-large"
          ? `Image too large to preview: ${path}`
          : reason === "denied"
            ? previewFailureTitle("denied", path)
            : reason === "unavailable"
              ? previewFailureTitle("error", path)
              : previewFailureTitle("missing", path);
      content = (
        <button
          type="button"
          data-testid="md-image-fallback"
          data-reason={reason}
          title={title}
          onClick={(e) =>
            stopAnd(e, () => void openLocalPath(source.candidates[0] ?? path))
          }
          className={reason === "not-found" ? FALLBACK_CHIP_CLASS : NEUTRAL_CHIP_CLASS}
        >
          <ImageOff className="size-3 shrink-0" aria-hidden />
          <span className="truncate">{refBasename(path)}</span>
        </button>
      );
    } else {
      const currentPath =
        source.candidates[candidateIndex] ?? source.candidates[0] ?? source.path;
      content = (
        <span className="inline-flex max-w-full flex-col items-start gap-0.5 align-middle">
          {/* Fetched with the auth header and shown as a `blob:` URL (D13/P9).
              `key` remounts the image per candidate so each candidate is
              fetched at most once; any non-ok status (404, 403, network,
              decode) moves to the next candidate exactly as `onError` did,
              remembering a 403 / other failure so the final chip stays honest.
              A 413 stops at this candidate: the file exists, it's just too
              big. */}
          <AuthedImg
            key={currentPath}
            url={api.filePreviewUrl(currentPath)}
            data-testid="md-image"
            data-md-src={src}
            data-path={currentPath}
            alt={alt ?? ""}
            title={title ?? currentPath}
            aria-label={alt || `Open ${refBasename(currentPath)}`}
            decoding="async"
            role="button"
            tabIndex={0}
            onClick={(e) => stopAnd(e, () => void openLocalPath(currentPath))}
            onKeyDown={(e) => {
              if (isActivationKey(e)) stopAnd(e, () => void openLocalPath(currentPath));
            }}
            onStatus={(status) => {
              if (status === "ok") return;
              if (status === "too-large") {
                setTooLarge(true);
                setFailed(true);
                return;
              }
              if (status === "denied") setSawDenied(true);
              else if (status === "error") setSawError(true);
              const next = candidateIndex + 1;
              if (next < source.candidates.length) setCandidateIndex(next);
              else setFailed(true);
            }}
            className={IMAGE_CLASS}
          />
          {alt && (
            <span data-testid="md-image-caption" className={CAPTION_CLASS}>
              {alt}
            </span>
          )}
        </span>
      );
    }
  }

  // The two dialogs are portaled to `document.body`: this component renders
  // inside a markdown `<p>`, and `Dialog` mounts a block-level `fixed`
  // backdrop when open — nesting that in a `<p>` is invalid HTML (React
  // warns in dev), and a non-portaled `fixed` element under the RunPanel
  // `<aside>`'s `translate-x` transform would be positioned relative to the
  // aside, not the viewport (same reason `ui/context-menu.tsx` portals).
  // Both dialogs render nothing while closed, so gating the portal on
  // whether either is actually open (rather than always mounting an inert
  // one) skips a `createPortal` call — and the two dialog components' own
  // no-op render — on every image/chip that never triggers one, which is
  // the overwhelming majority.
  return (
    <>
      {content}
      {(notFoundPath !== null || openError !== null) &&
        createPortal(
          <>
            <AttachmentNotFoundDialog path={notFoundPath} onClose={() => setNotFoundPath(null)} />
            <AttachmentOpenErrorDialog
              path={openError?.path ?? null}
              message={openError?.message ?? null}
              onClose={() => setOpenError(null)}
            />
          </>,
          document.body,
        )}
    </>
  );
};
