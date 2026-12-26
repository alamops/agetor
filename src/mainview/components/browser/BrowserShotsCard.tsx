import { memo, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Camera, ChevronLeft, ChevronRight, ExternalLink, FlaskConical, ImageOff, MessageSquareText, Play, Video } from "lucide-react";
import { toast } from "sonner";
import { AuthedImg } from "@/components/ui/authed-img";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { useAuthedObjectUrl } from "@/lib/authed-blob";
import { type BrowserShot, type BrowserShots, posterOf } from "../../../shared/browser-tools.ts";

const minutes = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
const captionOf = ({ as, seconds }: BrowserShot): string => [as, seconds !== undefined && minutes(seconds)].filter(Boolean).join(", ");
/** The files a shot stands for: with something to compare with, both. */
const sidesOf = ({ path, before }: BrowserShot): { path: string; side: string }[] => (before ? [{ path: before, side: "Before" }, { path, side: "After" }] : [{ path, side: "" }]);

/** What an agent photographed or filmed in the browser, in its conversation (docs/architecture/browser.md#agents). */
export const BrowserShotsCard = memo(function BrowserShotsCard({ notice: { label, url, shots, comment, tests } }: { notice: BrowserShots }) {
  const Icon = tests ? FlaskConical : comment !== undefined ? MessageSquareText : shots.some((s) => s.seconds !== undefined) ? Video : Camera;
  return (
    <div data-testid="browser-shots" className="rounded-md border border-border/60 bg-card p-3">
      <div className="flex items-center gap-2 text-sm">
        <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 font-medium [overflow-wrap:anywhere]">{label}</span>
        <span className="ml-auto min-w-0 max-w-[45%] truncate text-xs text-muted-foreground" title={url}>{url.replace(/^https?:\/\//, "")}</span>
      </div>
      {comment !== undefined && <p className="mt-1.5 whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{comment}</p>}
      <Shots label={label} shots={shots} className="mt-2" />
    </div>
  );
});

/** Small ones, each of which opens large. */
export function Shots({ label, shots, className }: { label: string; shots: BrowserShot[]; className?: string }) {
  const [at, setAt] = useState<number | null>(null);
  return (
    <>
      <div className={cn("flex flex-wrap items-end gap-2 empty:hidden", className)}>
        {shots.map((shot, i) => (
          <button
            key={shot.path}
            type="button"
            aria-label={`${shot.seconds === undefined ? "Show" : "Play"} ${label}${shot.as && `, ${shot.as}`}`}
            onClick={() => setAt(i)}
            className="flex max-w-full flex-col items-start gap-1 rounded-md outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <span className="flex max-w-full items-start gap-1">
              {sidesOf(shot).map(({ path, side }) => (
                <span key={path} className={cn("relative flex min-w-0 flex-col items-start gap-1", side && "max-w-[50%]")}>
                  {side && <span className="text-2xs text-muted-foreground">{side}</span>}
                  <span className="relative block max-w-full">
                    <Picture file={shot.seconds === undefined ? path : posterOf(path)} shot={shot} alt={[label, side, shot.as].filter(Boolean).join(", ")} className="max-h-44 max-w-full rounded-md border border-border/60 object-contain" />
                    {shot.seconds !== undefined && <span aria-hidden className="absolute inset-0 m-auto flex size-9 items-center justify-center rounded-full bg-black/60 text-white"><Play className="size-4 translate-x-px fill-current" /></span>}
                  </span>
                </span>
              ))}
            </span>
            {captionOf(shot) && <span className="text-2xs tabular-nums text-muted-foreground">{captionOf(shot)}</span>}
          </button>
        ))}
      </div>
      {at !== null && <ShotDialog label={label} shots={shots} at={at} onAt={setAt} onClose={() => setAt(null)} />}
    </>
  );
}

function Gone({ what }: { what: string }) {
  return <span className="flex h-20 w-28 items-center justify-center rounded-md border border-border/60 text-muted-foreground" title={`This ${what} is no longer there`}><ImageOff className="size-5" aria-hidden /></span>;
}

function Waiting({ shot, className }: { shot: BrowserShot; className: string }) {
  return <span aria-hidden className={cn("block animate-pulse rounded-md bg-muted/30", className)} style={{ aspectRatio: `${shot.width} / ${shot.height}`, maxWidth: "100%" }} />;
}

function Picture({ file, shot, alt, className }: { file: string; shot: BrowserShot; alt: string; className: string }) {
  const [gone, setGone] = useState(false);
  if (gone) return <Gone what="picture" />;
  return (
    <AuthedImg
      url={api.filePreviewUrl(file)}
      alt={alt}
      className={className}
      style={{ maxWidth: `min(100%, ${shot.width}px)` }}
      placeholder={<Waiting shot={shot} className="h-44" />}
      onStatus={(status) => status !== "ok" && setGone(true)}
    />
  );
}

/** It plays at once, without sound, because it has none. */
function Film({ file, shot, label }: { file: string; shot: BrowserShot; label: string }) {
  const { src, status } = useAuthedObjectUrl(api.filePreviewUrl(file));
  const [broken, setBroken] = useState(false);
  if (broken) return <p className="max-w-xs text-sm text-muted-foreground">This video doesn't play here. Open the file to see it in another app.</p>;
  if (status === "loading") return <Waiting shot={shot} className="h-[60vh]" />;
  if (!src) return <Gone what="video" />;
  return <video data-testid="browser-video" src={src} aria-label={label} controls autoPlay muted playsInline onError={() => setBroken(true)} className="max-h-[70vh] max-w-full rounded-md" />;
}

function ShotDialog({ label, shots, at, onAt, onClose }: { label: string; shots: BrowserShot[]; at: number; onAt: (at: number) => void; onClose: () => void }) {
  const shot = shots[at]!;
  const turn = (by: number) => onAt((at + by + shots.length) % shots.length);
  const latest = useRef(turn);
  latest.current = turn;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") latest.current(e.key === "ArrowLeft" ? -1 : 1);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  return createPortal(
    <Dialog open onClose={onClose} labelledBy="browser-shot-title" className="flex max-h-[92vh] w-auto max-w-[92vw] flex-col">
      <DialogHeader>
        <DialogTitle id="browser-shot-title">{[label, shot.as].filter(Boolean).join(", ")}</DialogTitle>
      </DialogHeader>
      <DialogBody className="flex min-h-0 justify-center gap-3">
        {sidesOf(shot).map(({ path, side }) => (
          <div key={path} className="flex min-w-0 flex-col gap-1.5 self-start">
            {side && <span className="text-xs font-medium text-muted-foreground">{side}</span>}
            {shot.seconds === undefined
              ? <Picture file={path} shot={shot} alt={[label, side, shot.as].filter(Boolean).join(", ")} className="h-auto max-w-full" />
              : <Film file={path} shot={shot} label={[label, side].filter(Boolean).join(", ")} />}
          </div>
        ))}
      </DialogBody>
      <DialogFooter>
        {shots.length > 1 && (
          <div className="mr-auto flex items-center gap-1">
            <Button size="icon" variant="ghost" className="size-7" aria-label="Previous picture" onClick={() => turn(-1)}><ChevronLeft className="size-4" /></Button>
            <span className="text-xs tabular-nums text-muted-foreground">{at + 1} of {shots.length}</span>
            <Button size="icon" variant="ghost" className="size-7" aria-label="Next picture" onClick={() => turn(1)}><ChevronRight className="size-4" /></Button>
          </div>
        )}
        <Button size="sm" variant="outline" className="gap-1.5" onClick={() => void api.openPath({ path: shot.path }).catch((e: unknown) => void toast.error(e instanceof Error ? e.message : String(e)))}>
          <ExternalLink className="size-3.5" aria-hidden />Open the file
        </Button>
        <Button size="sm" onClick={onClose}>Close</Button>
      </DialogFooter>
    </Dialog>,
    document.body,
  );
}
