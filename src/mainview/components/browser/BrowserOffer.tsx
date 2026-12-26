import { Button } from "@/components/ui/button";
import { formatBytes } from "@/lib/retention-prefs";
import type { BrowserDownload } from "../../../shared/browser.ts";
import type { DeviceTool, ToolDownload } from "../../../shared/device.ts";

interface Props {
  download: BrowserDownload;
  onDownload: () => void;
}

function Progress({ got, total, what = "Chrome" }: { got: number; total: number; what?: string }) {
  const all = total > 0 && got >= total;
  return (
    <div className="w-full max-w-60 space-y-1.5" data-testid="browser-download-progress">
      <div role="progressbar" aria-label={`Downloading ${what}`} aria-valuemin={0} aria-valuemax={total || undefined} aria-valuenow={total ? got : undefined} className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
        <div className="h-full rounded-full bg-primary transition-[width] duration-300 motion-reduce:transition-none" style={{ width: total ? `${(got / total) * 100}%` : 0 }} />
      </div>
      <p className="text-2xs tabular-nums text-muted-foreground">{all ? "Unpacking…" : total ? `${formatBytes(got)} of ${formatBytes(total)}` : "Starting the download…"}</p>
    </div>
  );
}

/** In a page's place while there is no browser on the computer (docs/architecture/browser.md#a-chrome-of-its-own). */
export function BrowserOffer({ download: { progress, failed }, onDownload, onAgain }: Props & { onAgain: () => void }) {
  return (
    <>
      <p className="text-sm font-medium">There is no Chrome on this computer</p>
      <p className="max-w-sm text-xs text-muted-foreground">
        Agetor can get one from Google for this browser alone, about 200 MB. Or install Chrome or Edge yourself and try again.
      </p>
      {progress ? <Progress {...progress} /> : (
        <div className="mt-2 flex gap-2">
          <Button size="sm" data-testid="browser-download" onClick={onDownload}>Download Chrome</Button>
          <Button size="sm" variant="outline" onClick={onAgain}>Try again</Button>
        </div>
      )}
      {failed && <p role="alert" className="max-w-sm break-words text-xs text-danger">{failed}</p>}
    </>
  );
}

/** The one Agetor got doesn't update itself. */
export function OldBrowser({ download: { progress, failed }, onDownload }: Props) {
  return (
    <div className="flex shrink-0 items-center gap-3 border-b border-border/60 bg-warning/10 px-3 py-1.5 text-xs" data-testid="browser-old">
      <p className="min-w-0 flex-1">{failed ?? "This Chrome is some weeks old. A new one closes the security holes found since."}</p>
      {progress ? <Progress {...progress} /> : <Button size="sm" variant="outline" className="h-6 px-2 text-xs" onClick={onDownload}>Update</Button>}
    </div>
  );
}

interface ToolProps {
  tool: DeviceTool;
  download: ToolDownload;
  onDownload: () => void;
}

/** In a device's place while the program that shows it is not here (docs/architecture/devices.md#the-tools). */
export function ToolOffer({ tool, download: { progress, failed }, onDownload }: ToolProps) {
  return (
    <>
      <p className="text-sm font-medium">One more program for iPhones</p>
      <p className="max-w-sm text-xs text-muted-foreground">
        Xcode can start this device, but not show it here. {tool} can, an open source program of a few megabytes. Agetor gets it from npm and keeps it to itself.
      </p>
      {progress ? <Progress {...progress} what={tool} /> : <Button size="sm" className="mt-2" data-testid="device-tool-download" onClick={onDownload}>Download {tool}</Button>}
      {failed && <p role="alert" className="max-w-sm break-words text-xs text-danger">{failed}</p>}
    </>
  );
}
