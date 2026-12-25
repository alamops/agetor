import { memo, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Camera, ChevronLeft, ChevronRight, ExternalLink, ImageOff } from "lucide-react";
import { toast } from "sonner";
import { AuthedImg } from "@/components/ui/authed-img";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { api } from "@/lib/api";
import type { BrowserShot, BrowserShots } from "../../../shared/browser-tools.ts";

/** What an agent photographed in the browser, in its conversation (docs/architecture/browser.md#agents). */
export const BrowserShotsCard = memo(function BrowserShotsCard({ notice: { label, url, shots } }: { notice: BrowserShots }) {
  const [at, setAt] = useState<number | null>(null);
  return (
    <div data-testid="browser-shots" className="rounded-md border border-border/60 bg-card p-3">
      <div className="flex items-center gap-2 text-sm">
        <Camera className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 font-medium [overflow-wrap:anywhere]">{label}</span>
        <span className="ml-auto min-w-0 max-w-[45%] truncate text-xs text-muted-foreground" title={url}>{url.replace(/^https?:\/\//, "")}</span>
      </div>
      <div className="mt-2 flex flex-wrap items-end gap-2">
        {shots.map((shot, i) => (
          <button
            key={shot.path}
            type="button"
            aria-label={`Show ${label}${shot.as && `, ${shot.as}`}`}
            onClick={() => setAt(i)}
            className="flex max-w-full flex-col gap-1 rounded-md outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <Picture shot={shot} label={label} className="max-h-44 max-w-full rounded-md border border-border/60 object-contain" />
            {shot.as && <span className="text-2xs text-muted-foreground">{shot.as}</span>}
          </button>
        ))}
      </div>
      {at !== null && <ShotDialog label={label} shots={shots} at={at} onAt={setAt} onClose={() => setAt(null)} />}
    </div>
  );
});

function Picture({ shot, label, className }: { shot: BrowserShot; label: string; className: string }) {
  const [gone, setGone] = useState(false);
  if (gone) return <span className="flex h-20 w-28 items-center justify-center rounded-md border border-border/60 text-muted-foreground" title="This picture is no longer there"><ImageOff className="size-5" aria-hidden /></span>;
  return (
    <AuthedImg
      url={api.filePreviewUrl(shot.path)}
      alt={[label, shot.as].filter(Boolean).join(", ")}
      className={className}
      style={{ maxWidth: `min(100%, ${shot.width}px)` }}
      placeholder={<span aria-hidden className="block h-44 animate-pulse rounded-md bg-muted/30" style={{ aspectRatio: `${shot.width} / ${shot.height}`, maxWidth: "100%" }} />}
      onStatus={(status) => status !== "ok" && setGone(true)}
    />
  );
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
      <DialogBody className="flex min-h-0 justify-center">
        <Picture key={shot.path} shot={shot} label={label} className="h-auto max-w-full self-start" />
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
